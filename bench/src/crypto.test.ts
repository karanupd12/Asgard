// Unit tests for packages/shared/src/crypto.ts.  Run: pnpm --filter @asgard/bench test:crypto
import assert from "node:assert/strict";
import { test } from "node:test";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  buildKeyBinding,
  deriveKeyPair,
  encryptBytes,
  decryptBytes,
  fromB64,
  generateFileKey,
  generateVaultKeys,
  isV2Wrap,
  kekFromPasskeyPrf,
  kekFromRecoveryCode,
  KeyVerificationError,
  newRecoveryCode,
  openKeyring,
  publicBundle,
  recoverPersonalSign,
  sealKeyring,
  selfKeys,
  toB64,
  toHex,
  unwrapFileKey,
  verifyKeyRecord,
  wrapFileKey,
  type KeyRecord,
  type VaultKeys,
} from "@asgard/shared/crypto";

async function user(legacy = false) {
  const account = privateKeyToAccount(generatePrivateKey());
  const legacyKp = legacy ? deriveKeyPair(await account.signMessage({ message: "v1 stand-in" })) : null;
  const keys = generateVaultKeys(legacyKp);
  const binding = buildKeyBinding(account.address, keys);
  const record: KeyRecord = {
    address: account.address.toLowerCase(),
    publicKey: legacyKp ? toHex(legacyKp.publicKey) : null,
    bundle: publicBundle(keys),
    binding,
    signature: await account.signMessage({ message: binding }),
  };
  return { account, keys, record, addr: account.address.toLowerCase() };
}

test("recoverPersonalSign matches viem's EIP-191 signing", async () => {
  const a = privateKeyToAccount(generatePrivateKey());
  const msg = "Asgard key binding v2\n\nhello ✓ unicode";
  assert.equal(recoverPersonalSign(msg, await a.signMessage({ message: msg })), a.address.toLowerCase());
});

test("a signed key record verifies; every tampering is rejected", async () => {
  const alice = await user(true);
  const v = verifyKeyRecord(alice.addr, alice.record);
  assert.deepEqual(v.x25519, alice.keys.x25519.publicKey);

  const attacker = await user();
  const cases: Record<string, KeyRecord> = {
    "server swaps in its own X25519": { ...alice.record, bundle: { ...alice.record.bundle!, x25519: attacker.record.bundle!.x25519 } },
    "server swaps in its own X-Wing": { ...alice.record, bundle: { ...alice.record.bundle!, xwing: attacker.record.bundle!.xwing } },
    "server swaps the whole bundle + binding": { ...attacker.record, address: alice.addr },
    "legacy key substituted": { ...alice.record, publicKey: toHex(attacker.keys.x25519.publicKey) },
    "binding edited": { ...alice.record, binding: alice.record.binding!.replace("Issued At", "Issued  At") },
    "unsigned (no v2 keys)": { ...alice.record, signature: null },
  };
  for (const [name, rec] of Object.entries(cases)) {
    assert.throws(() => verifyKeyRecord(alice.addr, rec), KeyVerificationError, name);
  }
});

test("v2 wrap: owner -> viewer round trip, authenticated sender, post-quantum ciphertext", async () => {
  const owner = await user();
  const viewer = await user();
  const fileKey = generateFileKey();
  const wrapped = await wrapFileKey(fileKey, owner.keys, verifyKeyRecord(viewer.addr, viewer.record));
  assert.ok(isV2Wrap(wrapped));
  assert.ok(wrapped.length < 2048, `wrapped key fits the API limit (${wrapped.length})`);

  const ownerPub = verifyKeyRecord(owner.addr, owner.record);
  assert.deepEqual(await unwrapFileKey(wrapped, viewer.keys, ownerPub), fileKey);

  // Wrong recipient can't open it; a forged sender identity doesn't open it either.
  const eve = await user();
  await assert.rejects(unwrapFileKey(wrapped, eve.keys, ownerPub));
  await assert.rejects(unwrapFileKey(wrapped, viewer.keys, verifyKeyRecord(eve.addr, eve.record)));
});

test("self-wrap and v1 legacy unwrap after migration", async () => {
  const me = await user(true);
  const fk = generateFileKey();
  assert.deepEqual(await unwrapFileKey(await wrapFileKey(fk, me.keys, selfKeys(me.addr, me.keys)), me.keys, selfKeys(me.addr, me.keys)), fk);

  // A v1 self-wrap made before migration (static ECDH with the legacy key) still opens.
  const { x25519 } = await import("@noble/curves/ed25519");
  const { hkdf } = await import("@noble/hashes/hkdf");
  const { sha256 } = await import("@noble/hashes/sha256");
  const legacy = me.keys.legacy!;
  const kek = hkdf(sha256, x25519.getSharedSecret(legacy.privateKey, legacy.publicKey), undefined, new TextEncoder().encode("asgard-kek-v1"), 32);
  const v1 = toB64(await encryptBytes(kek, fk));
  assert.ok(!isV2Wrap(v1));
  assert.deepEqual(await unwrapFileKey(v1, me.keys, selfKeys(me.addr, me.keys)), fk);
});

test("keyring sealing: passkey and recovery-code unlockers, bound to the address", async () => {
  const me = await user(true);
  const prf = crypto.getRandomValues(new Uint8Array(32));
  const sealed = await sealKeyring(me.keys, kekFromPasskeyPrf(prf), me.addr);
  const opened: VaultKeys = await openKeyring(sealed, kekFromPasskeyPrf(prf), me.addr);
  assert.deepEqual(opened.x25519.privateKey, me.keys.x25519.privateKey);
  assert.deepEqual(opened.xwing.publicKey, me.keys.xwing.publicKey);
  assert.deepEqual(opened.legacy!.publicKey, me.keys.legacy!.publicKey);

  await assert.rejects(openKeyring(sealed, kekFromPasskeyPrf(new Uint8Array(32)), me.addr), "wrong passkey");
  await assert.rejects(openKeyring(sealed, kekFromPasskeyPrf(prf), "0x" + "11".repeat(20)), "keyring moved to another account");

  const code = newRecoveryCode();
  assert.match(code, /^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/);
  const sealedR = await sealKeyring(me.keys, kekFromRecoveryCode(code), me.addr);
  // Codes are forgiving about case, spacing and look-alike characters.
  const typed = code.toLowerCase().replace(/-/g, " ").replace(/0/g, "o").replace(/1/g, "l");
  assert.deepEqual((await openKeyring(sealedR, kekFromRecoveryCode(typed), me.addr)).x25519.privateKey, me.keys.x25519.privateKey);
  assert.throws(() => kekFromRecoveryCode("too-short"));
});

test("file encryption round trip", async () => {
  const k = generateFileKey();
  const data = crypto.getRandomValues(new Uint8Array(1000));
  assert.deepEqual(new Uint8Array(await decryptBytes(k, await encryptBytes(k, data))), data);
  assert.equal(fromB64(toB64(data)).length, 1000);
});
