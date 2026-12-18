/**
 * Asgard client-side encryption. See SECURITY.md for the threat model.
 *
 * Files
 *  - Every file gets a random 256-bit AES-GCM key. Ciphertext = iv(12) || AES-GCM(data).
 *
 * Vault keys (v2)
 *  - Each user has a random *vault keyring*: a static X25519 key plus an X-Wing key
 *    (X25519 + ML-KEM-768 hybrid KEM, draft-connolly-cfrg-xwing). Nothing is derived from a
 *    wallet signature, so a phishing site that gets the user to sign something learns nothing.
 *  - The keyring is sealed (AES-GCM) under a KEK from an *unlocker* and stored by the API, which
 *    can't open it: a passkey (WebAuthn PRF output, origin-bound so phishing-resistant) or a
 *    128-bit recovery code shown once at setup.
 *  - The public half (a *bundle*) is published with a wallet signature over a *binding* message,
 *    so a compromised server can't substitute its own key (clients verify before every wrap).
 *
 * Sharing a file key (wrap format "v2.")
 *  - KEK = HKDF(X-Wing shared secret || X25519(senderStatic, recipientStatic), info binds both
 *    static public keys). Confidential if *either* X25519 or ML-KEM holds, so ciphertext
 *    harvested from IPFS today stays safe against a future quantum computer. The static ECDH
 *    term authenticates the sender, so the server can't slip in a key it chose.
 *
 * Legacy (v1, read-only)
 *  - v1 derived an X25519 key from a signature over KEY_DERIVATION_MESSAGE and wrapped with
 *    static ECDH. It is kept only to decrypt existing wraps and to migrate users to v2.
 */
import { x25519 } from "@noble/curves/ed25519";
import { secp256k1 } from "@noble/curves/secp256k1";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";
import { keccak_256 } from "@noble/hashes/sha3";
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils";
import { ml_kem768_x25519 as xwing } from "@noble/post-quantum/hybrid.js";

// ------------------------------------------------------------------ encoding

const strip0x = (h: string) => (h.startsWith("0x") ? h.slice(2) : h);
export const toHex = (b: Uint8Array) => "0x" + bytesToHex(b);
export const fromHex = (h: string) => hexToBytes(strip0x(h));

export function toB64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s);
}
export function fromB64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));

// ------------------------------------------------------------------ file encryption

async function aesKey(raw: Uint8Array, usage: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw as BufferSource, { name: "AES-GCM" }, false, usage);
}

export function generateFileKey(): Uint8Array {
  return random(32);
}

export async function encryptBytes(key: Uint8Array, data: ArrayBuffer | Uint8Array, aad?: Uint8Array): Promise<Uint8Array> {
  const iv = random(12);
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, ...(aad ? { additionalData: aad as BufferSource } : {}) },
    await aesKey(key, ["encrypt"]),
    data as BufferSource,
  );
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(ct), 12);
  return out;
}

export async function decryptBytes(key: Uint8Array, blob: ArrayBuffer | Uint8Array, aad?: Uint8Array): Promise<ArrayBuffer> {
  const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  return crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytes.subarray(0, 12) as BufferSource, ...(aad ? { additionalData: aad as BufferSource } : {}) },
    await aesKey(key, ["decrypt"]),
    bytes.subarray(12) as BufferSource,
  );
}

// ------------------------------------------------------------------ legacy v1 (read-only)

/** v1 only. Signing this derives the legacy key; used once, to migrate a v1 user to v2. */
export const KEY_DERIVATION_MESSAGE =
  "Asgard vault key v1\n\n" +
  "Sign to unlock your encrypted vault in this browser.\n" +
  "This is free, sends no transaction, and the signature never leaves your device.";

export interface KeyPair {
  privateKey: Uint8Array;
  publicKey: Uint8Array;
}

/** v1 only: the legacy X25519 keypair from a signature of KEY_DERIVATION_MESSAGE. */
export function deriveKeyPair(signatureHex: string): KeyPair {
  const privateKey = hkdf(sha256, fromHex(signatureHex), utf8ToBytes("asgard"), utf8ToBytes("x25519-v1"), 32);
  return { privateKey, publicKey: x25519.getPublicKey(privateKey) };
}

function kekV1(myPrivate: Uint8Array, theirPublic: Uint8Array): Uint8Array {
  return hkdf(sha256, x25519.getSharedSecret(myPrivate, theirPublic), undefined, utf8ToBytes("asgard-kek-v1"), 32);
}

async function unwrapKeyV1(wrapped: string, myPrivate: Uint8Array, otherPublic: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await decryptBytes(kekV1(myPrivate, otherPublic), fromB64(wrapped)));
}

// ------------------------------------------------------------------ vault keys (v2)

export interface VaultKeys {
  /** Static X25519 key: authenticates the sender of a wrapped key. */
  x25519: KeyPair;
  /** X-Wing (X25519 + ML-KEM-768) key: post-quantum confidentiality. secretKey is its 32-byte seed. */
  xwing: KeyPair;
  /** The v1 key, kept after migration so old wraps still open. Null for users who started on v2. */
  legacy: KeyPair | null;
}

export function generateVaultKeys(legacy: KeyPair | null = null): VaultKeys {
  const xPriv = x25519.utils.randomPrivateKey();
  const kw = xwing.keygen(random(32));
  return {
    x25519: { privateKey: xPriv, publicKey: x25519.getPublicKey(xPriv) },
    xwing: { privateKey: kw.secretKey, publicKey: kw.publicKey },
    legacy,
  };
}

function serializeKeyring(k: VaultKeys): Uint8Array {
  return utf8ToBytes(
    JSON.stringify({ v: 2, x25519: toHex(k.x25519.privateKey), xwing: toHex(k.xwing.privateKey), legacy: k.legacy ? toHex(k.legacy.privateKey) : null }),
  );
}

function parseKeyring(raw: Uint8Array): VaultKeys {
  const j = JSON.parse(new TextDecoder().decode(raw)) as { v: number; x25519: string; xwing: string; legacy: string | null };
  if (j.v !== 2) throw new Error(`unsupported keyring version ${j.v}`);
  const xPriv = fromHex(j.x25519);
  const xwSeed = fromHex(j.xwing);
  const legacyPriv = j.legacy ? fromHex(j.legacy) : null;
  return {
    x25519: { privateKey: xPriv, publicKey: x25519.getPublicKey(xPriv) },
    xwing: { privateKey: xwSeed, publicKey: xwing.getPublicKey(xwSeed) },
    legacy: legacyPriv ? { privateKey: legacyPriv, publicKey: x25519.getPublicKey(legacyPriv) } : null,
  };
}

const keyringAad = (address: string) => utf8ToBytes("asgard-keyring-v2|" + address.toLowerCase());

/** Seal the keyring under an unlocker's KEK. The address is bound in as AAD. */
export async function sealKeyring(keys: VaultKeys, kek: Uint8Array, address: string): Promise<string> {
  return toB64(await encryptBytes(kek, serializeKeyring(keys), keyringAad(address)));
}

/** Open a sealed keyring. Throws if the KEK (passkey or recovery code) is wrong. */
export async function openKeyring(sealed: string, kek: Uint8Array, address: string): Promise<VaultKeys> {
  return parseKeyring(new Uint8Array(await decryptBytes(kek, fromB64(sealed), keyringAad(address))));
}

// Unlockers ---------------------------------------------------------------------

/** WebAuthn PRF input. The authenticator mixes it with a per-credential secret. */
export const PASSKEY_PRF_SALT = sha256(utf8ToBytes("asgard-vault-v2 prf salt"));

export function kekFromPasskeyPrf(prfOutput: Uint8Array): Uint8Array {
  return hkdf(sha256, prfOutput, utf8ToBytes("asgard-keyring"), utf8ToBytes("passkey-v2"), 32);
}

// Crockford base32: no I, L, O, U, so codes survive handwriting and reading aloud.
const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A new recovery code: 160 random bits as 32 base32 characters in groups of 4. */
export function newRecoveryCode(): string {
  return formatRecoveryCode(random(20));
}

/** Format 20 bytes as a recovery code. Use newRecoveryCode(); this is exposed for test fixtures. */
export function formatRecoveryCode(bytes: Uint8Array): string {
  if (bytes.length !== 20) throw new Error("recovery code needs 20 bytes");
  let bits = 0, acc = 0, out = "";
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out.match(/.{4}/g)!.join("-");
}

function decodeRecoveryCode(code: string): Uint8Array {
  const clean = code.toUpperCase().replace(/[^0-9A-Z]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  if (clean.length !== 32) throw new Error("A recovery code has 32 characters");
  const out = new Uint8Array(20);
  let bits = 0, acc = 0, i = 0;
  for (const ch of clean) {
    const v = B32.indexOf(ch);
    if (v < 0) throw new Error(`Invalid character "${ch}" in recovery code`);
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out[i++] = (acc >>> (bits - 8)) & 255;
      bits -= 8;
    }
  }
  return out;
}

export function kekFromRecoveryCode(code: string): Uint8Array {
  return hkdf(sha256, decodeRecoveryCode(code), utf8ToBytes("asgard-keyring"), utf8ToBytes("recovery-v2"), 32);
}

// ------------------------------------------------------------------ public keys + binding

/** The public half of a vault keyring, as published through the API. */
export interface PublicBundle {
  v: 2;
  x25519: string; // 0x-hex, 32 bytes
  xwing: string; // base64, 1216 bytes
}

/** What GET /api/keys/{address} returns. */
export interface KeyRecord {
  address: string;
  /** Legacy v1 X25519 public key (hex), if the user ever had one. */
  publicKey: string | null;
  bundle: PublicBundle | null;
  binding: string | null;
  signature: string | null;
}

/** Public keys that passed verifyKeyRecord: safe to wrap file keys to. */
export interface VerifiedKeys {
  address: string;
  x25519: Uint8Array;
  xwing: Uint8Array;
  legacy: Uint8Array | null;
  /** Short fingerprint to compare out-of-band and pin (TOFU). */
  fingerprint: string;
}

export function publicBundle(k: VaultKeys): PublicBundle {
  return { v: 2, x25519: toHex(k.x25519.publicKey), xwing: toB64(k.xwing.publicKey) };
}

export function keyFingerprint(x25519Pub: Uint8Array, xwingPub: Uint8Array): string {
  const h = bytesToHex(sha256(concatBytes(x25519Pub, xwingPub))).slice(0, 32).toUpperCase();
  return h.match(/.{4}/g)!.join(" ");
}

const BINDING_HEADER = "Asgard key binding v2";

/** The message the wallet signs to publish its vault keys. Parsed by the API too (keys.go). */
export function buildKeyBinding(address: string, k: VaultKeys, issuedAt = new Date()): string {
  return [
    BINDING_HEADER,
    "",
    "Publish my Asgard encryption keys so people can share photos with me.",
    "This is free and sends no transaction.",
    "",
    `Address: ${address.toLowerCase()}`,
    `X25519: ${toHex(k.x25519.publicKey)}`,
    `X-Wing SHA-256: ${toHex(sha256(k.xwing.publicKey))}`,
    `Legacy X25519: ${k.legacy ? toHex(k.legacy.publicKey) : "none"}`,
    `Issued At: ${issuedAt.toISOString()}`,
  ].join("\n");
}

function bindingFields(binding: string): Record<string, string> {
  const lines = binding.replace(/\r\n/g, "\n").split("\n");
  if (lines[0] !== BINDING_HEADER) throw new Error("not an Asgard v2 key binding");
  const f: Record<string, string> = {};
  for (const l of lines) {
    const i = l.indexOf(": ");
    if (i > 0) f[l.slice(0, i)] = l.slice(i + 2);
  }
  return f;
}

/** Recover the address that produced an EIP-191 personal_sign signature over `message`. */
export function recoverPersonalSign(message: string, signatureHex: string): string {
  const msg = utf8ToBytes(message);
  const hash = keccak_256(concatBytes(utf8ToBytes(`\x19Ethereum Signed Message:\n${msg.length}`), msg));
  const sig = fromHex(signatureHex);
  if (sig.length !== 65) throw new Error("signature must be 65 bytes");
  const v = sig[64] >= 27 ? sig[64] - 27 : sig[64];
  const pub = secp256k1.Signature.fromCompact(sig.subarray(0, 64)).addRecoveryBit(v).recoverPublicKey(hash).toRawBytes(false);
  return "0x" + bytesToHex(keccak_256(pub.subarray(1)).subarray(12));
}

export class KeyVerificationError extends Error {}

/**
 * Verify that a key record was published by `address`'s wallet: the binding names this address
 * and exactly these keys, and the wallet signed it. Throws KeyVerificationError otherwise.
 * Call this before wrapping any file key to a recipient (C3 in SECURITY.md).
 */
export function verifyKeyRecord(address: string, r: KeyRecord): VerifiedKeys {
  const fail = (why: string): never => {
    throw new KeyVerificationError(`keys for ${address} failed verification: ${why}`);
  };
  if (!r.bundle || !r.binding || !r.signature) fail("no signed v2 keys published");
  const { bundle, binding, signature } = r as Required<{ [K in keyof KeyRecord]: NonNullable<KeyRecord[K]> }>;
  const addr = address.toLowerCase();
  let f: Record<string, string> = {};
  try {
    f = bindingFields(binding);
  } catch (e) {
    fail((e as Error).message);
  }
  const xPub = fromHex(bundle.x25519);
  const xwPub = fromB64(bundle.xwing);
  if (r.address.toLowerCase() !== addr) fail("record is for another address");
  if (f["Address"] !== addr) fail("binding names another address");
  if (xPub.length !== 32 || f["X25519"] !== toHex(xPub)) fail("X25519 key doesn't match the binding");
  if (xwPub.length !== xwing.lengths.publicKey || f["X-Wing SHA-256"] !== toHex(sha256(xwPub))) fail("X-Wing key doesn't match the binding");
  const legacy = f["Legacy X25519"];
  if ((legacy === "none" ? null : legacy) !== (r.publicKey ? r.publicKey.toLowerCase() : null)) fail("legacy key doesn't match the binding");
  let signer = "";
  try {
    signer = recoverPersonalSign(binding, signature);
  } catch (e) {
    fail(`bad signature (${(e as Error).message})`);
  }
  if (signer !== addr) fail("not signed by this wallet");
  return { address: addr, x25519: xPub, xwing: xwPub, legacy: r.publicKey ? fromHex(r.publicKey) : null, fingerprint: keyFingerprint(xPub, xwPub) };
}

/** This user's own keys in VerifiedKeys form (for wrapping to yourself). */
export function selfKeys(address: string, k: VaultKeys): VerifiedKeys {
  return {
    address: address.toLowerCase(),
    x25519: k.x25519.publicKey,
    xwing: k.xwing.publicKey,
    legacy: k.legacy?.publicKey ?? null,
    fingerprint: keyFingerprint(k.x25519.publicKey, k.xwing.publicKey),
  };
}

// ------------------------------------------------------------------ wrapping file keys (v2)

const WRAP_V2 = "v2.";

function kekV2(ssPQ: Uint8Array, ssStatic: Uint8Array, senderX: Uint8Array, recipientX: Uint8Array): Uint8Array {
  return hkdf(sha256, concatBytes(ssPQ, ssStatic), undefined, concatBytes(utf8ToBytes("asgard-kek-v2"), senderX, recipientX), 32);
}

/** Wrap a file key from `me` to a verified recipient (or to yourself via selfKeys). */
export async function wrapFileKey(fileKey: Uint8Array, me: VaultKeys, recipient: VerifiedKeys): Promise<string> {
  const { cipherText, sharedSecret } = xwing.encapsulate(recipient.xwing);
  const ssStatic = x25519.getSharedSecret(me.x25519.privateKey, recipient.x25519);
  const kek = kekV2(sharedSecret, ssStatic, me.x25519.publicKey, recipient.x25519);
  return WRAP_V2 + toB64(concatBytes(cipherText, await encryptBytes(kek, fileKey)));
}

/** The sender's public keys, as needed to unwrap: verified keys, or a legacy v1 key alone. */
export interface SenderKeys {
  x25519?: Uint8Array;
  legacy?: Uint8Array | null;
}

export const isV2Wrap = (wrapped: string) => wrapped.startsWith(WRAP_V2);

/** Unwrap a file key that `sender` wrapped for `me`. Handles v2 and legacy v1 wraps. */
export async function unwrapFileKey(wrapped: string, me: VaultKeys, sender: SenderKeys): Promise<Uint8Array> {
  if (isV2Wrap(wrapped)) {
    if (!sender.x25519) throw new Error("the owner has no v2 keys");
    const raw = fromB64(wrapped.slice(WRAP_V2.length));
    const ctLen = xwing.lengths.cipherText!;
    const ssPQ = xwing.decapsulate(raw.subarray(0, ctLen), me.xwing.privateKey);
    const ssStatic = x25519.getSharedSecret(me.x25519.privateKey, sender.x25519);
    const kek = kekV2(ssPQ, ssStatic, sender.x25519, me.x25519.publicKey);
    return new Uint8Array(await decryptBytes(kek, raw.subarray(ctLen)));
  }
  if (!me.legacy) throw new Error("this file was shared with your old (v1) key, which this keyring doesn't have");
  if (!sender.legacy) throw new Error("the owner's old (v1) key is unknown");
  return unwrapKeyV1(wrapped, me.legacy.privateKey, sender.legacy);
}

/**
 * The keys to unwrap a file from `owner`. Your own files use your own keys. Another owner's
 * signed v2 keys are verified (throws KeyVerificationError if the server tampered with them).
 * An owner who never set up v2 has only legacy v1 wraps; their v1 key is used unverified, which
 * risks integrity (a forged image) but not confidentiality. See SECURITY.md.
 */
export function senderKeys(owner: string, rec: KeyRecord | null, myAddress: string, mine: VaultKeys): SenderKeys {
  if (owner.toLowerCase() === myAddress.toLowerCase()) return selfKeys(myAddress, mine);
  if (rec?.bundle) return verifyKeyRecord(owner, rec);
  return { legacy: rec?.publicKey ? fromHex(rec.publicKey) : null };
}
