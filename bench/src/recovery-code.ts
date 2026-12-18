// Prints the recovery codes the bench uses for the dev accounts (Dev #1-3), so a vault the bench
// set up (`pnpm seed` / `pnpm e2e`) can be opened in the browser. A vault set up in the browser
// has its own random code instead, shown once at setup; these codes won't open it.
// Local chain only: the dev keys, and so these codes, are public.
import { Client, DEV_KEYS, loadConfig } from "./client.js";

const cfg = await loadConfig();
if (cfg.chainId !== 31337) throw new Error("dev recovery codes exist only on the local chain");
DEV_KEYS.forEach((k, i) => {
  const c = new Client(k, cfg);
  console.log(`Dev #${i + 1}  ${c.address}  ${c.recoveryCode}`);
});
console.log("\n(Valid only for vaults the bench created. Browser-created vaults use the code shown at setup.)");
