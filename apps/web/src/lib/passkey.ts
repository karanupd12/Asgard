/**
 * Passkeys as vault unlockers, via the WebAuthn PRF extension.
 *
 * The authenticator holds a per-credential secret and returns HMAC(secret, salt) only after user
 * verification (fingerprint, face, PIN), and only to the origin the passkey was created on. That
 * output becomes the KEK that seals the vault keyring (kekFromPasskeyPrf). A phishing site on
 * another origin can't get it, unlike a wallet signature, which any site can request.
 *
 * Nothing is verified server-side: the secret is the PRF output, which the server never sees.
 */
import { PASSKEY_PRF_SALT } from "@asgard/shared/crypto";

export class PasskeyUnsupportedError extends Error {}
export class PasskeyCancelledError extends Error {}

interface PrfResults {
  prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } };
}

const b64url = (b: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s: string) =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

export function passkeysAvailable(): boolean {
  return typeof window !== "undefined" && !!window.PublicKeyCredential && !!navigator.credentials && window.isSecureContext;
}

function wrapError(e: unknown): Error {
  const name = (e as DOMException)?.name;
  if (name === "NotAllowedError" || name === "AbortError") return new PasskeyCancelledError("Passkey request was cancelled or timed out.");
  if (name === "NotSupportedError") return new PasskeyUnsupportedError("This browser or device can't create passkeys.");
  return e instanceof Error ? e : new Error(String(e));
}

const prfExt = () => ({ prf: { eval: { first: PASSKEY_PRF_SALT as BufferSource } } }) as AuthenticationExtensionsClientInputs;

/** Ask the authenticator for the PRF output of one of `credentialIds`. */
export async function assertPasskey(credentialIds: string[]): Promise<{ credentialId: string; prf: Uint8Array }> {
  let cred: PublicKeyCredential | null;
  try {
    cred = (await navigator.credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rpId: location.hostname,
        allowCredentials: credentialIds.map((id) => ({ type: "public-key" as const, id: fromB64url(id) as BufferSource })),
        userVerification: "required",
        timeout: 120_000,
        extensions: prfExt(),
      },
    })) as PublicKeyCredential | null;
  } catch (e) {
    throw wrapError(e);
  }
  if (!cred) throw new PasskeyCancelledError("No passkey was selected.");
  const out = (cred.getClientExtensionResults() as PrfResults).prf?.results?.first;
  if (!out) throw new PasskeyUnsupportedError("This passkey doesn't support the PRF extension needed to unlock a vault.");
  return { credentialId: b64url(cred.rawId), prf: new Uint8Array(out) };
}

/** Create a passkey for this wallet's vault and return its PRF output. */
export async function createPasskey(address: string): Promise<{ credentialId: string; prf: Uint8Array }> {
  // A stable, opaque user handle per wallet (so re-creating replaces rather than duplicates).
  const userId = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("asgard|" + address.toLowerCase()));
  let cred: PublicKeyCredential | null;
  try {
    cred = (await navigator.credentials.create({
      publicKey: {
        rp: { name: "Asgard", id: location.hostname },
        user: {
          id: userId,
          name: `asgard-${address.slice(2, 8).toLowerCase()}`,
          displayName: `Asgard vault ${address.slice(0, 6)}…${address.slice(-4)}`,
        },
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        pubKeyCredParams: [
          { type: "public-key", alg: -7 }, // ES256
          { type: "public-key", alg: -257 }, // RS256
        ],
        authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
        timeout: 120_000,
        extensions: prfExt(),
      },
    })) as PublicKeyCredential | null;
  } catch (e) {
    throw wrapError(e);
  }
  if (!cred) throw new PasskeyCancelledError("Passkey creation was cancelled.");
  const credentialId = b64url(cred.rawId);
  const ext = cred.getClientExtensionResults() as PrfResults;
  if (ext.prf?.results?.first) return { credentialId, prf: new Uint8Array(ext.prf.results.first) };
  if (ext.prf?.enabled === false || !ext.prf) {
    throw new PasskeyUnsupportedError("This passkey provider doesn't support the PRF extension needed to unlock a vault.");
  }
  // Many authenticators only evaluate PRF during an assertion: ask once more.
  return assertPasskey([credentialId]);
}
