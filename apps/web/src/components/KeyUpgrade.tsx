import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { useKeySync } from "@/hooks/useKeySync";
import { shortAddr } from "@/lib/utils";
import { useVault } from "@/providers/VaultProvider";

/**
 * Once per unlock, quietly (re)wrap any file keys the API reports as missing or still v1:
 * after a v1 -> v2 migration this upgrades the owner's own copies and every viewer's to
 * post-quantum wraps, so harvested v1 ciphertext stops being the only copy. Renders nothing.
 */
export function KeyUpgrade() {
  const { keys } = useVault();
  const syncKeys = useKeySync();
  const ran = useRef<object | null>(null);

  useEffect(() => {
    if (!keys || ran.current === keys) return;
    ran.current = keys;
    syncKeys()
      .then((r) => {
        for (const a of r.changed) toast.warning(`${shortAddr(a)}'s keys changed. Review them on the Sharing page before sharing new photos.`);
      })
      .catch((e) => console.warn("key upgrade failed", e));
  }, [keys, syncKeys]);

  return null;
}
