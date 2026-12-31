import { useEffect, useRef, useState } from "react";
import { AlertCircle } from "lucide-react";
import { postJson } from "@/lib/api";
import { storeToken } from "@/lib/platform";
import { useApp } from "@/store";
import { Button } from "@/components/ui/Button";
import { Field } from "@/components/ui/fields";
import { PasswordInput } from "@/components/ui/PasswordInput";
import { useToast } from "@/components/ui/Toaster";
import { MIN_PASSWORD } from "@/components/AuthDialog";

/** What a refused change says, and under which field: `{ field, message }`
 *  with field "current", "next" or null for the form as a whole. */
export function changeFailure(err) {
  const status = err?.status;
  const said = String(err?.message || "").trim();
  if (status == null) {
    return { field: null,
      message: "We couldn't reach Thryft Shop. Check your connection and try again. "
        + "Your password hasn't changed." };
  }
  if (status === 429) {
    return { field: null, message: "Too many tries. Wait a few minutes, then try again." };
  }
  // The server's "wrong current password" is a 403 so that it is never
  // read as "signed out" (backend/routers/auth.py auth_password_change).
  if (status === 403) {
    return { field: "current", message: said || "That password doesn't match. Try again." };
  }
  if (status === 401) {
    return { field: null,
      message: "You've been signed out. Log in again to change your password." };
  }
  if (status >= 500) {
    return { field: null,
      message: "Changing passwords isn't working right now. Try again in a few minutes. "
        + "Your password hasn't changed." };
  }
  if ((status === 400 || status === 422) && /password/i.test(said)) {
    return { field: "next", message: said };
  }
  return { field: null, message: said || "That didn't work. Try again." };
}

// Change the password of the signed-in account, given the current one. The
// server signs every other device out and hands this one a fresh session --
// which the native app must keep (storeToken), or its next request would go
// out on the token that was just retired.
export function ChangePasswordCard() {
  const { setUser } = useApp();
  const { toast } = useToast();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  // { current?, next?, form? }
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const currentRef = useRef(null);
  const nextRef = useRef(null);
  const focusNext = useRef(null);

  useEffect(() => {
    const where = focusNext.current;
    focusNext.current = null;
    if (where === "current") currentRef.current?.focus();
    else if (where === "next") nextRef.current?.focus();
  }, [errors]);

  const edited = (field) => setErrors((was) => {
    if (!was[field] && !was.form) return was;
    const out = { ...was };
    delete out[field];
    delete out.form;
    return out;
  });

  const submit = async (e) => {
    e.preventDefault();
    if (inFlight.current) return;
    const found = {};
    if (!current) found.current = "Enter your current password.";
    if (!next) found.next = "Choose a new password.";
    else if (next.length < MIN_PASSWORD) found.next = `Use at least ${MIN_PASSWORD} characters.`;
    else if (next === current) found.next = "Choose a password you haven't been using here.";
    if (found.current || found.next) {
      focusNext.current = found.current ? "current" : "next";
      setErrors(found);
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setErrors({});
    try {
      const res = await postJson("/api/auth/password/change",
        { current_password: current, new_password: next });
      if (res.token) storeToken(res.token);
      if (res.user) setUser(res.user);
      setCurrent("");
      setNext("");
      toast(res.message || "Password changed.", { kind: "success", ttl: 8000 });
    } catch (err) {
      const { field, message } = changeFailure(err);
      if (field) focusNext.current = field;
      setErrors(field ? { [field]: message } : { form: message });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  return (
    <form method="post" noValidate onSubmit={submit} className="flex flex-col gap-4 pb-4">
      <p className="text-15 text-ink-secondary">
        Every other device signed in to this account will be signed out. This one stays signed in.
      </p>
      <Field label="Current password" error={errors.current}>
        <PasswordInput
          ref={currentRef}
          name="current-password"
          autoComplete="current-password"
          enterKeyHint="next"
          value={current}
          onChange={(e) => { setCurrent(e.target.value); edited("current"); }}
        />
      </Field>
      <Field label="New password" note={`At least ${MIN_PASSWORD} characters.`} error={errors.next}>
        <PasswordInput
          ref={nextRef}
          name="new-password"
          autoComplete="new-password"
          enterKeyHint="go"
          minLength={MIN_PASSWORD}
          passwordrules={`minlength: ${MIN_PASSWORD};`}
          value={next}
          onChange={(e) => { setNext(e.target.value); edited("next"); }}
        />
      </Field>
      {errors.form && (
        <p role="alert" className="flex items-start gap-2 rounded-input bg-error-soft px-3.5 py-3 text-15 leading-snug font-medium text-error-ink">
          <AlertCircle size={18} className="shrink-0 mt-[0.1em]" aria-hidden />
          <span className="min-w-0">{errors.form}</span>
        </p>
      )}
      <Button type="submit" variant="primary" size="lg" className="self-start" loading={busy}>
        {busy ? "Changing…" : "Change password"}
      </Button>
    </form>
  );
}
