// Security regression checks against the running stack (see SECURITY.md for the threat model).
//
//   pnpm --filter @asgard/bench security
//
// Each check reproduces a real attack and asserts the defense holds. Exit code 1 if any fail.
import { Client, DEV_KEYS, HttpError, loadConfig, BASE } from "./client.js";

let failed = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${name}\n      ${(e as Error).message}`);
  }
}
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

/** Raw multipart upload, bypassing the client's encryption: what an attacker would send. */
async function rawUpload(c: Client, bytes: Uint8Array, meta: Record<string, unknown>) {
  const form = new FormData();
  form.append("meta", JSON.stringify(meta));
  form.append("file", new Blob([bytes as BlobPart]), "file");
  return c.req<{ file: { cid: string } }>("POST", "/uploads", form);
}

const XSS = new TextEncoder().encode(
  `<!DOCTYPE html><html><body><script>fetch("/api/me").then(r=>r.text()).then(t=>document.title="PWNED:"+t)</script></body></html>`,
);

async function main() {
  const cfg = await loadConfig();
  const attacker = new Client(DEV_KEYS[2], cfg);
  await attacker.login();
  console.log(`Security checks against ${BASE}\n`);

  // C1: an attacker pins HTML labelled as "encrypted" so the API skips its image sniff, then
  // sends victims to /ipfs/<cid>, which is served on the app's own origin.
  let pinnedCid: string | null = null;
  await check("C1 HTML disguised as ciphertext is rejected at upload", async () => {
    try {
      const r = await rawUpload(attacker, XSS, { title: "x", mime: "image/png", encrypted: true, wrappedKey: "v2." + "A".repeat(1576) });
      pinnedCid = r.file.cid;
      throw new Error(`upload accepted (cid ${pinnedCid})`);
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      assert(e.status === 415, `expected 415, got ${e.status}`);
    }
  });

  // Whatever is on IPFS (pinned before the fix, or by anyone via another node) must not run
  // as the app. Check the gateway's response headers on a known CID.
  await check("C1 gateway responses are sandboxed (CSP sandbox, attachment, nosniff)", async () => {
    const cid = pinnedCid ?? (await rawUpload(attacker, PNG, { title: "probe", mime: "image/png", encrypted: false })).file.cid;
    const res = await fetch(`${BASE}/ipfs/${cid}`);
    const csp = res.headers.get("content-security-policy") ?? "";
    const disp = res.headers.get("content-disposition") ?? "";
    const nosniff = res.headers.get("x-content-type-options") ?? "";
    console.log(`      content-type=${res.headers.get("content-type")} csp="${csp}" disposition="${disp}" nosniff="${nosniff}"`);
    assert(/\bsandbox\b/.test(csp), "missing CSP sandbox");
    assert(disp.startsWith("attachment"), "missing Content-Disposition: attachment");
    assert(nosniff === "nosniff", "missing X-Content-Type-Options: nosniff");
  });

  // H1: the app shell must forbid inline/third-party script and framing.
  await check("H1 app shell sends a strict CSP and anti-framing headers", async () => {
    const res = await fetch(`${BASE}/`);
    const csp = res.headers.get("content-security-policy") ?? "";
    assert(csp.includes("script-src 'self'") && !/script-src[^;]*unsafe-inline/.test(csp), `weak script-src: ${csp}`);
    assert(csp.includes("frame-ancestors 'none'"), "missing frame-ancestors 'none'");
    const html = await res.text();
    assert(!html.includes("fonts.googleapis.com"), "third-party fonts still loaded");
    assert(!/<script>(?!<\/script>)/.test(html), "inline <script> present (blocked by CSP)");
  });

  // M1: unauthenticated nonce floods are throttled per IP.
  await check("M1 /auth/nonce is rate limited", async () => {
    let limited = false;
    for (let i = 0; i < 80 && !limited; i++) {
      const r = await fetch(`${BASE}/api/auth/nonce`, { method: "POST" });
      if (r.status === 429) limited = true;
    }
    assert(limited, "80 nonce requests in a row were never throttled");
  });

  // M1: a spoofed True-Client-IP must not buy a fresh rate-limit budget.
  await check("M1 spoofed client-IP headers don't bypass the limit", async () => {
    const r = await fetch(`${BASE}/api/auth/nonce`, { method: "POST", headers: { "True-Client-IP": "203.0.113.9", "X-Real-IP": "203.0.113.9" } });
    assert(r.status === 429, `spoofed header got a fresh budget (status ${r.status})`);
  });

  console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll security checks passed");
  process.exit(failed ? 1 : 0);
}

// 1×1 transparent PNG.
const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0),
);

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
