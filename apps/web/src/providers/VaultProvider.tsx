import type { Keyring, KeyRecord, Me, VaultFile } from "@asgard/shared";
import {
  buildKeyBinding,
  deriveKeyPair,
  generateVaultKeys,
  KEY_DERIVATION_MESSAGE,
  kekFromPasskeyPrf,
  kekFromRecoveryCode,
  newRecoveryCode,
  openKeyring,
  publicBundle,
  sealKeyring,
  senderKeys,
  unwrapFileKey,
  type SenderKeys,
  type VaultKeys,
} from "@asgard/shared/crypto";
import { useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useAccount, useSignMessage } from "wagmi";
import { VaultDialogs, type VaultPrompt, type VaultPromptInput } from "@/components/VaultDialogs";
import { api } from "@/lib/api";
import { assertPasskey, createPasskey, PasskeyCancelledError, PasskeyUnsupportedError, passkeysAvailable } from "@/lib/passkey";

/**
 * Holds the user's vault keys (v2) in memory only, for this tab. See SECURITY.md (C2, H2).
 *
 * Unlock opens the sealed keyring the API stores for this wallet, with a passkey (WebAuthn PRF:
 * origin-bound, so a phishing site can't use it) or the recovery code. First run sets the vault
 * up: random keys (plus the v1 key when migrating, so old photos still open), a passkey, a
 * recovery code, and a wallet-signed binding that publishes the public keys.
 *
 * No step derives a key from a wallet signature any more, so signing something on a phishing
 * site can't leak the vault.
 */
interface VaultCtx {
  keys: VaultKeys | null;
  unlocking: boolean;
  unlock: () => Promise<VaultKeys>;
  fileKey: (file: VaultFile, ownerKeys: KeyRecord | null) => Promise<Uint8Array>;
  /** Add a passkey on this device to an unlocked vault (e.g. after unlocking with the code). */
  addPasskey: () => Promise<void>;
}

export class VaultCancelledError extends Error {
  constructor() {
    super("Unlock was cancelled.");
  }
}

const Ctx = createContext<VaultCtx | null>(null);

export function useVault(): VaultCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error("useVault outside VaultProvider");
  return v;
}

export function VaultProvider({ children }: { children: ReactNode }) {
  const { address } = useAccount();
  const { signMessageAsync } = useSignMessage();
  const qc = useQueryClient();

  const [keys, setKeys] = useState<VaultKeys | null>(null);
  const [unlocking, setUnlocking] = useState(false);
  const [prompt, setPrompt] = useState<VaultPrompt | null>(null);
  const unlockPromise = useRef<Promise<VaultKeys> | null>(null);
  const fileKeys = useRef(new Map<number, Promise<Uint8Array>>());
  const senders = useRef(new Map<string, SenderKeys>());

  useEffect(() => {
    setKeys(null);
    setPrompt(null);
    unlockPromise.current = null;
    fileKeys.current.clear();
    senders.current.clear();
  }, [address]);

  /** Show a dialog and wait for the user. Rejects with VaultCancelledError if they close it. */
  const ask = useCallback(
    <T,>(make: (resolve: (v: T) => void) => VaultPromptInput) =>
      new Promise<T>((resolve, reject) => {
        const p = make((v) => {
          setPrompt(null);
          resolve(v);
        });
        setPrompt({ ...p, cancel: () => (setPrompt(null), reject(new VaultCancelledError())) } as VaultPrompt);
      }),
    [],
  );

  const publish = useCallback(
    async (addr: string, k: VaultKeys) => {
      const binding = buildKeyBinding(addr, k);
      const signature = await signMessageAsync({ message: binding });
      await api.put("/me/keys", { bundle: publicBundle(k), binding, signature });
    },
    [signMessageAsync],
  );

  /** Show a new recovery code, and store the keyring sealed under it only once it's saved. */
  const saveRecovery = useCallback(
    async (addr: string, k: VaultKeys) => {
      const code = newRecoveryCode();
      await ask<void>((done) => ({ kind: "show-code", code, done }));
      await api.put("/me/keyrings", { kind: "recovery", sealed: await sealKeyring(k, kekFromRecoveryCode(code), addr) });
    },
    [ask],
  );

  const storePasskey = useCallback(async (addr: string, k: VaultKeys) => {
    const { credentialId, prf } = await createPasskey(addr);
    await api.put("/me/keyrings", { kind: "passkey", credentialId, sealed: await sealKeyring(k, kekFromPasskeyPrf(prf), addr) });
  }, []);

  const openExisting = useCallback(
    async (addr: string, keyrings: Keyring[]): Promise<VaultKeys> => {
      const passkeys = keyrings.filter((k) => k.kind === "passkey");
      const recovery = keyrings.find((k) => k.kind === "recovery");
      const tryPasskey = async () => {
        const { credentialId, prf } = await assertPasskey(passkeys.map((p) => p.credentialId!));
        const kr = passkeys.find((p) => p.credentialId === credentialId);
        if (!kr) throw new Error("That passkey isn't registered for this vault.");
        return openKeyring(kr.sealed, kekFromPasskeyPrf(prf), addr);
      };
      if (passkeys.length && passkeysAvailable()) {
        try {
          return await tryPasskey();
        } catch (e) {
          if (!recovery) throw e;
          // Fall through to the recovery code (no passkey on this device, or cancelled).
        }
      }
      if (!recovery) throw new Error("This vault has no recovery code and no usable passkey on this device.");
      return ask<VaultKeys>((done) => ({
        kind: "enter-code",
        canUsePasskey: passkeys.length > 0 && passkeysAvailable(),
        tryPasskey: async () => done(await tryPasskey()),
        tryCode: async (code: string) => {
          let kek: Uint8Array;
          try {
            kek = kekFromRecoveryCode(code);
          } catch (e) {
            throw new Error((e as Error).message);
          }
          try {
            done(await openKeyring(recovery.sealed, kek, addr));
          } catch {
            throw new Error("That recovery code doesn't open this vault. Check it and try again.");
          }
        },
      }));
    },
    [ask],
  );

  const setup = useCallback(
    async (addr: string, me: Me): Promise<VaultKeys> => {
      const migrating = !!me.publicKey;
      const usePasskey = await ask<boolean>((done) => ({ kind: "setup", migrating, passkeys: passkeysAvailable(), done }));
      // Migration: the v1 key is derived one last time so old photos keep opening. It goes into
      // the keyring; nothing is derived from a signature after this.
      const legacy = migrating ? deriveKeyPair(await signMessageAsync({ message: KEY_DERIVATION_MESSAGE })) : null;
      const k = generateVaultKeys(legacy);
      if (usePasskey) {
        try {
          await storePasskey(addr, k);
        } catch (e) {
          if (!(e instanceof PasskeyCancelledError || e instanceof PasskeyUnsupportedError)) throw e;
          // Carry on with the recovery code alone; a passkey can be added later.
        }
      }
      await saveRecovery(addr, k);
      return k;
    },
    [ask, saveRecovery, signMessageAsync, storePasskey],
  );

  const unlock = useCallback(async () => {
    if (keys) return keys;
    if (unlockPromise.current) return unlockPromise.current;
    if (!address) throw new Error("Connect a wallet first");
    const addr = address.toLowerCase();
    unlockPromise.current = (async () => {
      setUnlocking(true);
      try {
        const me = await api.get<Me>("/me");
        const { keyrings } = await api.get<{ keyrings: Keyring[] }>("/me/keyrings");
        const fresh = keyrings.length === 0;
        const k = fresh ? await setup(addr, me) : await openExisting(addr, keyrings);
        // A half-finished setup (tab closed before the code was saved) gets a recovery code now.
        if (!fresh && !keyrings.some((r) => r.kind === "recovery")) await saveRecovery(addr, k);
        if (fresh || !me.hasVaultKeys) await publish(addr, k);
        qc.invalidateQueries({ queryKey: ["me"] });
        setKeys(k);
        return k;
      } catch (e) {
        unlockPromise.current = null;
        throw e;
      } finally {
        setUnlocking(false);
      }
    })();
    return unlockPromise.current;
  }, [address, keys, openExisting, publish, qc, saveRecovery, setup]);

  const addPasskey = useCallback(async () => {
    if (!address) throw new Error("Connect a wallet first");
    await storePasskey(address.toLowerCase(), await unlock());
  }, [address, storePasskey, unlock]);

  const fileKey = useCallback(
    (file: VaultFile, ownerKeys: KeyRecord | null) => {
      const cached = fileKeys.current.get(file.id);
      if (cached) return cached;
      if (!keys || !address) return Promise.reject(new Error("vault locked"));
      if (!file.wrappedKey) return Promise.reject(new Error("no key shared for this file yet"));
      const p = (async () => {
        // Verify the owner's keys once per published binding (throws if the server swapped them).
        const cacheKey = `${file.owner}|${ownerKeys?.signature ?? ownerKeys?.publicKey ?? ""}`;
        let sender = senders.current.get(cacheKey);
        if (!sender) {
          sender = senderKeys(file.owner, ownerKeys, address, keys);
          senders.current.set(cacheKey, sender);
        }
        return unwrapFileKey(file.wrappedKey!, keys, sender);
      })();
      p.catch(() => fileKeys.current.delete(file.id));
      fileKeys.current.set(file.id, p);
      return p;
    },
    [address, keys],
  );

  const value = useMemo<VaultCtx>(() => ({ keys, unlocking, unlock, fileKey, addPasskey }), [keys, unlocking, unlock, fileKey, addPasskey]);
  return (
    <Ctx.Provider value={value}>
      {children}
      <VaultDialogs prompt={prompt} />
    </Ctx.Provider>
  );
}
