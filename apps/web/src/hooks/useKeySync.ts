import type { KeyRecord, MissingKey, VaultFile } from "@asgard/shared";
import { selfKeys, unwrapFileKey, verifyKeyRecord, wrapFileKey, type VerifiedKeys } from "@asgard/shared/crypto";
import { useCallback } from "react";
import { useAccount } from "wagmi";
import { api } from "@/lib/api";
import { checkPin } from "@/lib/keypin";
import { useVault } from "@/providers/VaultProvider";

export interface SyncResult {
  wrapped: number;
  /** Viewers whose keys changed since this browser first shared with them (held back). */
  changed: string[];
  /** Viewers whose published keys failed signature verification (never shared with). */
  invalid: string[];
}

/**
 * Shares encrypted file keys with current viewers, and upgrades v1 wraps to v2: for every
 * (file, recipient) pair the API reports, unwrap our own copy and re-wrap it for the recipient.
 *
 * A recipient's keys are used only if their wallet signed them (verifyKeyRecord) and they match
 * the fingerprint this browser pinned the first time (checkPin). Runs after uploads and grants.
 */
export function useKeySync() {
  const { unlock } = useVault();
  const { address } = useAccount();

  return useCallback(async (): Promise<SyncResult> => {
    const result: SyncResult = { wrapped: 0, changed: [], invalid: [] };
    if (!address) return result;
    const { missing } = await api.get<{ missing: MissingKey[] }>("/keys/missing");
    if (missing.length === 0) return result;
    const keys = await unlock();
    const me = address.toLowerCase();
    const mine = selfKeys(me, keys);

    const recipients = new Map<string, VerifiedKeys | null>([[me, mine]]);
    for (const r of new Set(missing.map((m) => m.recipient.toLowerCase()))) {
      if (recipients.has(r)) continue;
      try {
        const v = verifyKeyRecord(r, await api.get<KeyRecord>(`/keys/${r}`));
        if (checkPin(r, v.fingerprint) === "changed") {
          result.changed.push(r);
          recipients.set(r, null);
        } else {
          recipients.set(r, v);
        }
      } catch {
        result.invalid.push(r);
        recipients.set(r, null);
      }
    }

    const byFile = new Map<number, MissingKey[]>();
    for (const m of missing) if (recipients.get(m.recipient.toLowerCase())) byFile.set(m.fileId, [...(byFile.get(m.fileId) ?? []), m]);

    const out: { fileId: number; recipient: string; wrappedKey: string }[] = [];
    for (const [fileId, entries] of byFile) {
      try {
        const file = await api.get<VaultFile>(`/files/${fileId}`);
        if (!file.wrappedKey) continue;
        const fileKey = await unwrapFileKey(file.wrappedKey, keys, mine);
        for (const e of entries) {
          out.push({ fileId, recipient: e.recipient, wrappedKey: await wrapFileKey(fileKey, keys, recipients.get(e.recipient.toLowerCase())!) });
        }
      } catch (e) {
        // One unreadable file must not block sharing the rest.
        console.warn(`key sync: skipped file ${fileId}`, e);
      }
    }
    for (let i = 0; i < out.length; i += 500) await api.post("/keys/wrapped", { keys: out.slice(i, i + 500) });
    result.wrapped = out.length;
    return result;
  }, [address, unlock]);
}
