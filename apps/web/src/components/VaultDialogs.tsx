import { Check, Copy, Fingerprint, KeyRound, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { Button, Dialog, Input } from "./ui";

/** Dialogs the vault needs from the user while unlocking. Driven by VaultProvider. */
export type VaultPrompt =
  | { kind: "setup"; migrating: boolean; passkeys: boolean; done: (usePasskey: boolean) => void; cancel: () => void }
  | { kind: "show-code"; code: string; done: () => void; cancel: () => void }
  | {
      kind: "enter-code";
      canUsePasskey: boolean;
      tryCode: (code: string) => Promise<void>;
      tryPasskey: () => Promise<void>;
      cancel: () => void;
    };

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type VaultPromptInput = DistributiveOmit<VaultPrompt, "cancel">;

export function VaultDialogs({ prompt }: { prompt: VaultPrompt | null }) {
  return (
    <>
      <SetupDialog prompt={prompt?.kind === "setup" ? prompt : null} />
      <ShowCodeDialog prompt={prompt?.kind === "show-code" ? prompt : null} />
      <EnterCodeDialog prompt={prompt?.kind === "enter-code" ? prompt : null} />
    </>
  );
}

function SetupDialog({ prompt }: { prompt: Extract<VaultPrompt, { kind: "setup" }> | null }) {
  return (
    <Dialog
      open={!!prompt}
      onClose={() => prompt?.cancel()}
      title={prompt?.migrating ? "Upgrade your vault security" : "Set up your vault"}
      description={
        prompt?.migrating
          ? "Your vault key will move from a wallet signature to a passkey, and new photos get post-quantum encryption. Your existing photos stay readable."
          : "Your photos are encrypted with keys only you hold. Choose how to unlock them."
      }
    >
      {prompt && (
        <div className="space-y-5">
          <ul className="space-y-3 text-[15px] leading-relaxed">
            <li className="flex gap-3">
              <Fingerprint className="mt-0.5 h-5 w-5 shrink-0 text-accent" />
              <span>
                <span className="font-semibold">Passkey.</span>{" "}
                <span className="text-muted">Unlock with your fingerprint, face or device PIN. It only works on this site, so a look-alike site can't use it.</span>
              </span>
            </li>
            <li className="flex gap-3">
              <KeyRound className="mt-0.5 h-5 w-5 shrink-0 text-accent" />
              <span>
                <span className="font-semibold">Recovery code.</span>{" "}
                <span className="text-muted">A one-time code to save somewhere safe. You'll need it on a new device or if you lose your passkey.</span>
              </span>
            </li>
            {prompt.migrating && (
              <li className="flex gap-3">
                <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-accent" />
                <span className="text-muted">Your wallet asks you to sign twice: once to read your current photos, once to publish your new keys. Both are free.</span>
              </li>
            )}
          </ul>
          <div className="flex flex-wrap justify-end gap-2">
            {prompt.passkeys ? (
              <>
                <Button variant="ghost" onClick={() => prompt.done(false)}>
                  Use a recovery code only
                </Button>
                <Button onClick={() => prompt.done(true)}>
                  <Fingerprint className="h-4 w-4" /> Create passkey
                </Button>
              </>
            ) : (
              <Button onClick={() => prompt.done(false)}>Continue with a recovery code</Button>
            )}
          </div>
        </div>
      )}
    </Dialog>
  );
}

function ShowCodeDialog({ prompt }: { prompt: Extract<VaultPrompt, { kind: "show-code" }> | null }) {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    setSaved(false);
    setCopied(false);
  }, [prompt?.code]);
  return (
    <Dialog
      open={!!prompt}
      onClose={() => prompt?.cancel()}
      title="Save your recovery code"
      description="This is the only way into your vault without your passkey. Asgard can't show it again or reset it for you."
    >
      {prompt && (
        <div className="space-y-5">
          <div className="rounded-xl border border-border bg-surface-2 p-4 text-center font-mono text-[15px] font-medium tracking-wider select-all" data-testid="recovery-code">
            {prompt.code}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => navigator.clipboard?.writeText(prompt.code).then(() => setCopied(true), () => {})}
            >
              {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />} {copied ? "Copied" : "Copy"}
            </Button>
            <span className="text-sm text-muted">Store it in a password manager or on paper. Don't share it.</span>
          </div>
          <label className="flex items-start gap-3 text-[15px]">
            <input type="checkbox" className="mt-1 h-4 w-4 accent-[var(--color-accent)]" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
            I've saved my recovery code somewhere safe.
          </label>
          <div className="flex justify-end">
            <Button disabled={!saved} onClick={() => prompt.done()}>
              Continue
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

function EnterCodeDialog({ prompt }: { prompt: Extract<VaultPrompt, { kind: "enter-code" }> | null }) {
  const [code, setCode] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setCode("");
    setErr(null);
  }, [prompt]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={!!prompt}
      onClose={() => prompt?.cancel()}
      title="Unlock with your recovery code"
      description="There's no passkey for this vault on this device. Enter the recovery code you saved when you set up your vault."
    >
      {prompt && (
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            run(() => prompt.tryCode(code));
          }}
        >
          <Input
            autoFocus
            aria-label="Recovery code"
            placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
            className="font-mono tracking-wider"
            autoComplete="off"
            spellCheck={false}
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
          {err && <p className="text-sm text-danger">{err}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            {prompt.canUsePasskey && (
              <Button type="button" variant="ghost" disabled={busy} onClick={() => run(prompt.tryPasskey)}>
                <Fingerprint className="h-4 w-4" /> Try passkey again
              </Button>
            )}
            <Button type="submit" loading={busy} disabled={code.replace(/[^0-9a-z]/gi, "").length < 32}>
              Unlock
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
