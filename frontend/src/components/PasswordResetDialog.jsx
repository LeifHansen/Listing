import { useEffect, useRef, useState } from "react";
import { AlertCircle } from "lucide-react";
import { postJson } from "@/lib/api";
import { storeToken } from "@/lib/platform";
import { forgetResetLink, resetLinkToken } from "@/lib/resetLink";
import { useApp } from "@/store";
import { Dialog } from "@/components/ui/Dialog";
import { Button } from "@/components/ui/Button";
import { Field } from "@/components/ui/fields";
import { PasswordInput } from "@/components/ui/PasswordInput";
import { useToast } from "@/components/ui/Toaster";
import { MIN_PASSWORD } from "@/components/AuthDialog";

/** What a refused reset says, and where: `{ field, message, dead }`.
 *  `dead` is a link that cannot be used again (spent, expired, never sent):
 *  the only way on is a new one. */
export function resetFailure(err) {
  const status = err?.status;
  const said = String(err?.message || "").trim();
  if (status == null) {
    return { field: null,
      message: "We couldn't reach Thryft Shop. Check your connection and try again." };
  }
  if (status === 429) {
    return { field: null, message: "Too many tries. Wait a few minutes, then try again." };
  }
  if (status >= 500) {
    return { field: null,
      message: "Resetting passwords isn't working right now. Try again in a few minutes." };
  }
  if (status === 400 && /link/i.test(said)) {
    return { field: null, dead: true, message: said };
  }
  if ((status === 400 || status === 422) && /password/i.test(said)) {
    return { field: "password", message: said };
  }
  return { field: null, message: said || "That didn't work. Try again." };
}

// The page a "Reset your password" email opens: choose a new password, and
// the server signs this device in and every other one out. Mounted once with
// the app; open only while lib/resetLink holds a link.
export function PasswordResetDialog() {
  const { setUser, loadEbayStatus, loadBgRemovalStatus, setAuthOpen, setAuthMode } = useApp();
  const { toast } = useToast();
  const [token, setToken] = useState(() => resetLinkToken());
  const [password, setPassword] = useState("");
  // { password?, form?, dead? }
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const fieldRef = useRef(null);
  const focusNext = useRef(null);
  const open = token !== null;
  const dead = token === "" || !!errors.dead;

  useEffect(() => {
    const where = focusNext.current;
    focusNext.current = null;
    if (where === "password") fieldRef.current?.focus();
  }, [errors]);

  const close = () => {
    forgetResetLink();
    setToken(null);
    setPassword("");
    setErrors({});
  };

  const askAgain = () => {
    close();
    setAuthMode("forgot");
    setAuthOpen(true);
  };

  const submit = async (e) => {
    e.preventDefault();
    if (inFlight.current || dead) return;
    if (password.length < MIN_PASSWORD) {
      focusNext.current = "password";
      setErrors({ password: password
        ? `Use at least ${MIN_PASSWORD} characters.`
        : "Choose a new password." });
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setErrors({});
    try {
      const res = await postJson("/api/auth/password/reset", { token, password });
      if (res.token) storeToken(res.token);
      setUser(res.user);
      loadEbayStatus();
      loadBgRemovalStatus();
      close();
      toast(res.message || "Password updated. You're signed in.", { kind: "success", ttl: 10000 });
    } catch (err) {
      const { field, message, dead: spent } = resetFailure(err);
      if (field) focusNext.current = field;
      setErrors(field ? { [field]: message } : { form: message, dead: !!spent });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={close} title="Choose a new password"
      closeOnBackdrop={!busy}>
      {dead ? (
        <div className="flex flex-col gap-4">
          <p role="alert" className="flex items-start gap-2 rounded-input bg-error-soft px-3.5 py-3 text-15 leading-snug font-medium text-error-ink">
            <AlertCircle size={18} className="shrink-0 mt-[0.1em]" aria-hidden />
            <span className="min-w-0">
              {errors.form || "That reset link didn't come through whole. Request a new one."}
            </span>
          </p>
          <Button variant="primary" size="lg" className="w-full" onClick={askAgain}>
            Email me a new link
          </Button>
        </div>
      ) : (
        <form method="post" noValidate onSubmit={submit} className="flex flex-col gap-4">
          <p className="text-15 text-ink-secondary">
            Every other device signed in to this account will be signed out.
          </p>
          <Field label="New password" note={`At least ${MIN_PASSWORD} characters.`}
            error={errors.password}>
            <PasswordInput
              ref={fieldRef}
              name="new-password"
              autoComplete="new-password"
              enterKeyHint="go"
              minLength={MIN_PASSWORD}
              passwordrules={`minlength: ${MIN_PASSWORD};`}
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                setErrors((was) => (was.password || was.form ? {} : was));
              }}
            />
          </Field>
          {errors.form && (
            <p role="alert" className="flex items-start gap-2 rounded-input bg-error-soft px-3.5 py-3 text-15 leading-snug font-medium text-error-ink">
              <AlertCircle size={18} className="shrink-0 mt-[0.1em]" aria-hidden />
              <span className="min-w-0">{errors.form}</span>
            </p>
          )}
          <Button type="submit" variant="primary" size="lg" className="w-full" loading={busy}>
            {busy ? "Saving…" : "Set new password"}
          </Button>
        </form>
      )}
    </Dialog>
  );
}
