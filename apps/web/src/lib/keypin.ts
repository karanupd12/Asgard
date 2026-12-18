/**
 * Trust-on-first-use pinning of other people's vault keys (fingerprints), per browser.
 *
 * Signed bindings stop a server from inventing keys for a wallet, but a wallet owner can
 * legitimately publish new keys (new device, lost passkey + recovery reset), and so can anyone who
 * phishes a signature out of them. So a key that changes after you first shared with it is held
 * back until you confirm it on the Sharing page. Compare fingerprints out of band to be sure.
 */
const STORE = "asgard-keypins-v1";

type Pins = Record<string, string>; // address -> fingerprint

function load(): Pins {
  try {
    return JSON.parse(localStorage.getItem(STORE) ?? "{}") as Pins;
  } catch {
    return {};
  }
}

function save(p: Pins) {
  try {
    localStorage.setItem(STORE, JSON.stringify(p));
  } catch {
    /* storage full or disabled: pinning degrades to signature checks only */
  }
}

export type PinStatus = "new" | "match" | "changed";

/** Check a verified key's fingerprint against the pin; pins it if it's the first sighting. */
export function checkPin(address: string, fingerprint: string): PinStatus {
  const a = address.toLowerCase();
  const pins = load();
  if (!pins[a]) {
    pins[a] = fingerprint;
    save(pins);
    return "new";
  }
  return pins[a] === fingerprint ? "match" : "changed";
}

export function pinnedFingerprint(address: string): string | null {
  return load()[address.toLowerCase()] ?? null;
}

/** The user confirmed a changed key: trust it from now on. */
export function trustKey(address: string, fingerprint: string) {
  const pins = load();
  pins[address.toLowerCase()] = fingerprint;
  save(pins);
}
