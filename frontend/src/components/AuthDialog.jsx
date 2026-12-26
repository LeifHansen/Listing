import { useEffect, useId, useRef, useState } from "react";
import { AlertCircle, Eye, EyeOff } from "lucide-react";
import { cn } from "@/lib/utils";
import { postJson } from "@/lib/api";
import { storeToken } from "@/lib/platform";
import { useApp } from "@/store";
import { Dialog } from "@/components/ui/Dialog";
import { Button } from "@/components/ui/Button";
import { SiteLink } from "@/components/ui/SiteLink";
import { Field, Input } from "@/components/ui/fields";
import { BrandMark } from "@/components/BrandMark";

const MODES = [
  { id: "login", label: "Log in" },
  { id: "signup", label: "Sign up" },
];

// The shortest password the server takes (backend/routers/auth.py). Checked
// here as well so the seller hears it before a round trip; the server's own
// refusal still lands under the field if its rule ever changes.
export const MIN_PASSWORD = 8;

// Something, an @, something. Deliberately loose: the server decides what a
// real address is, this only catches a field left half-typed.
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+$/;

/** What the form says before anything is sent: `{ email?, password? }`, one
 *  sentence for each field that is not ready, or `{}`. */
export function checkAuthForm({ mode, email, password }) {
  const found = {};
  const typed = String(email || "").trim();
  if (!typed) found.email = "Enter your email address.";
  else if (!EMAIL_SHAPE.test(typed)) found.email = "Enter an email address like name@example.com.";
  if (!password) {
    found.password = mode === "signup" ? "Choose a password." : "Enter your password.";
  } else if (mode === "signup" && password.length < MIN_PASSWORD) {
    found.password = `Use at least ${MIN_PASSWORD} characters.`;
  }
  return found;
}

/** Where a refusal from the server goes and what it says.
 *
 *  `{ field: "email" | "password" | null, message }`. A refusal about one
 *  field goes under that field; everything else -- the wrong password, no
 *  connection, too many tries, the service being down -- is about the form
 *  as a whole and goes above the button.
 *
 *  None of it says whether an address has an account. A failed log-in names
 *  neither field (the server answers the same 401 for an unknown address
 *  and a wrong password, and the words must not undo that), and a sign-up
 *  that finds the address taken says only that this address cannot be used
 *  here, pointing at Log in.
 *
 *  And none of it is written for whoever runs the server: a missing
 *  database setting reaches the seller as "not available right now", not as
 *  the name of an environment variable. */
export function authFailure(err, mode) {
  const signup = mode === "signup";
  const status = err?.status;
  const said = String(err?.message || "").trim();
  // No answer at all: the request never got there, or the reply was lost.
  // Logging in or signing up again is safe either way (a sign-up that did
  // go through answers the second time as a taken address).
  if (status == null) {
    return { field: null,
      message: "We couldn't reach Thryft Shop. Check your connection and try again." };
  }
  if (status === 429) {
    return { field: null, message: "Too many tries. Wait a few minutes, then try again." };
  }
  if (status >= 500 || /DATABASE_URL|database/i.test(said)) {
    return { field: null, message: signup
      ? "Creating accounts isn't working right now. Try again in a few minutes."
      : "Logging in isn't working right now. Try again in a few minutes." };
  }
  if (status === 401) {
    return { field: null,
      message: "That email and password don't match. Check both and try again." };
  }
  if (status === 409) {
    return { field: null,
      message: "That email can't be used for a new account. If you've signed up before, "
        + "log in instead." };
  }
  if (status === 400 || status === 422) {
    if (/password/i.test(said)) return { field: "password", message: said };
    if (/e-?mail/i.test(said)) return { field: "email", message: said };
  }
  return { field: null, message: said || "That didn't work. Try again." };
}

/** Where a refused "email me a reset link" goes and what it says. The
 *  server answers the same words whether or not the address has an account,
 *  so nothing here can say either; what it refuses is the request itself. */
export function forgotFailure(err) {
  const status = err?.status;
  const said = String(err?.message || "").trim();
  if (status == null) {
    return { field: null,
      message: "We couldn't reach Thryft Shop. Check your connection and try again." };
  }
  if (status === 429) {
    return { field: null, message: "Too many tries. Wait a few minutes, then try again." };
  }
  // Mail is not set up on this server: its answer names where to write
  // instead, which is the one useful thing to say.
  if (err?.code === "mail_not_configured" && said) return { field: null, message: said };
  if (status >= 500 || /DATABASE_URL|database/i.test(said)) {
    return { field: null,
      message: "Resetting passwords isn't working right now. Try again in a few minutes." };
  }
  if ((status === 400 || status === 422) && /e-?mail/i.test(said)) {
    return { field: "email", message: said };
  }
  return { field: null, message: said || "That didn't work. Try again." };
}

// Log in / sign up. On success, resumes whatever action prompted the login
// (e.g. Shop-mode "Buy").
//
// A real <form>: Enter in either field submits it (the email field's Enter
// moves on to the password first while that is empty -- its key reads
// "Next"), a password manager sees a log-in being sent, and the phone's
// keyboard shows "Go" in the password field. The form sends itself on Return
// rather than leaving it to the browser, so it is one submission the same
// way in every web view. Each error sits under the field it is about and is
// announced; focus goes to the first field that needs fixing.
export function AuthDialog() {
  // `afterLogin` is a useRef created in the store; renamed to the `...Ref`
  // convention here so the React Compiler can tell it is a ref (it loses that
  // identity coming out of the context object) and allows the `.current` write
  // below. Same object either way — rename only.
  const { authOpen, setAuthOpen, authMode: mode, setAuthMode: setMode,
          setUser, loadEbayStatus, loadBgRemovalStatus,
          afterLogin: afterLoginRef } = useApp();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  // { email?, password?, form? } -- one sentence per place it is shown.
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  // What the server said after "Email me a link" -- the same words whether
  // or not the address has an account.
  const [sent, setSent] = useState("");
  // The busy flag is state, so it lands a render late: a tap on the button
  // and an Enter in a field in the same moment would both get past it. This
  // one is set before anything else happens.
  const inFlight = useRef(false);
  const emailRef = useRef(null);
  const passwordRef = useRef(null);
  const submitRef = useRef(null);
  const tabRefs = useRef({});
  // The field to put the caret in once the errors that name it are on
  // screen, so a screen reader reads the field with its error attached.
  const focusNext = useRef(null);
  // Whether the password field had the caret when the eye was pressed.
  const hadCaret = useRef(false);
  const id = useId();
  const panelId = `${id}-panel`;
  const tabId = (m) => `${id}-tab-${m}`;
  const signup = mode === "signup";
  // "Forgot password?": not a tab, a step off Log in with its own way back.
  const forgot = mode === "forgot";

  useEffect(() => {
    const field = focusNext.current;
    focusNext.current = null;
    if (field === "email") emailRef.current?.focus();
    else if (field === "password") passwordRef.current?.focus();
    else if (field === "button") {
      // A refusal about the whole form leaves the seller where they were,
      // with one exception: the button is disabled for the wait, and the
      // browser takes focus off a button the moment it is disabled. A
      // keyboard or screen-reader seller who pressed it was left on
      // nothing, the next Tab starting from the page behind the dialog.
      // It has its button back (enabled again by now) instead.
      const at = document.activeElement;
      if (!at || at === document.body) submitRef.current?.focus();
    }
  }, [errors]);

  const close = () => {
    setAuthOpen(false);
    setErrors({});
    setShowPassword(false);
    setSent("");
    // The next time the dialog opens it is to log in, not halfway through
    // a reset from last time.
    if (forgot) setMode("login");
  };

  const switchMode = (next, focus = false) => {
    if (inFlight.current) return;
    if (next !== mode) { setMode(next); setErrors({}); setSent(""); }
    if (focus) tabRefs.current[next]?.focus();
  };

  // Into the reset step with the address already typed, and back out of it.
  const toForgot = () => {
    switchMode("forgot");
    focusNext.current = "email";
    setErrors({});
  };
  const backToLogin = () => {
    switchMode("login");
    focusNext.current = "email";
    setErrors({});
  };

  const askForLink = async (e) => {
    e.preventDefault();
    if (inFlight.current) return;
    const found = checkAuthForm({ mode: "login", email, password: "-" });
    if (found.email) {
      focusNext.current = "email";
      setErrors({ email: found.email });
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setErrors({});
    setSent("");
    try {
      const res = await postJson("/api/auth/password/forgot", { email: email.trim() });
      setSent(res.message || "If there's an account for that address, we've emailed a link.");
    } catch (err) {
      const { field, message } = forgotFailure(err);
      focusNext.current = field || "button";
      setErrors(field ? { [field]: message } : { form: message });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  // The two tabs are one stop for Tab; the arrows move between them.
  const onTabKey = (e) => {
    const order = MODES.map((m) => m.id);
    const at = order.indexOf(mode);
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    let next = null;
    if (step) next = order[(at + step + order.length) % order.length];
    else if (e.key === "Home") next = order[0];
    else if (e.key === "End") next = order[order.length - 1];
    if (!next) return;
    e.preventDefault();
    switchMode(next, true);
  };

  // Typing in a field takes back what was said about it, and the form-wide
  // sentence with it: both described what was sent, not what is there now.
  const edited = (field) => setErrors((was) => {
    if (!was[field] && !was.form) return was;
    const next = { ...was };
    delete next[field];
    delete next.form;
    return next;
  });

  const submit = async (e) => {
    e.preventDefault();
    if (inFlight.current) return;
    const found = checkAuthForm({ mode, email, password });
    if (found.email || found.password) {
      focusNext.current = found.email ? "email" : "password";
      setErrors(found);
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setErrors({});
    try {
      const res = await postJson(`/api/auth/${signup ? "signup" : "login"}`, {
        email: email.trim(), password,
      });
      // The native shell can't use the session cookie (cross-origin), so the
      // server hands back a bearer token too; storeToken keeps it only there.
      storeToken(res.token);
      setUser(res.user);
      setEmail("");
      setPassword("");
      setShowPassword(false);
      setAuthOpen(false);
      // Both answer per seller, and the store last read them as nobody (at
      // boot or on sign-out): background removal's switch is the seller's own.
      loadEbayStatus();
      loadBgRemovalStatus();
      // Resume the action that was interrupted by the login prompt.
      const resume = afterLoginRef.current;
      afterLoginRef.current = null;
      if (resume) resume();
    } catch (err) {
      const { field, message } = authFailure(err, mode);
      focusNext.current = field || "button";
      setErrors(field ? { [field]: message } : { form: message });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const onReturn = (e) => {
    if (e.key !== "Enter" || e.nativeEvent?.isComposing || e.target.tagName !== "INPUT") return;
    // "Next" means next while there is somewhere to go: with the password
    // still empty, Return in the email field moves there instead of sending
    // a form that can only come back with "Enter your password".
    if (e.target === emailRef.current && !password) {
      e.preventDefault();
      passwordRef.current?.focus();
      return;
    }
    const form = e.currentTarget;
    if (typeof form.requestSubmit !== "function") return; // the browser's own Return does it
    e.preventDefault();
    form.requestSubmit();
  };

  const submitLabel = busy
    ? (signup ? "Creating account…" : "Logging in…")
    : (signup ? "Create account" : "Log in");

  const formError = errors.form && (
    <p
      role="alert"
      className="flex items-start gap-2 rounded-input bg-error-soft px-3.5 py-3 text-sm leading-snug font-medium text-error-ink"
    >
      <AlertCircle size={18} className="shrink-0 mt-[0.1em]" aria-hidden />
      <span className="min-w-0">{errors.form}</span>
    </p>
  );

  const emailField = (next) => (
    <Field label="Email" error={errors.email}>
      <Input
        ref={emailRef}
        name="email"
        type="email"
        autoComplete="email"
        inputMode="email"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        enterKeyHint={next}
        placeholder="you@email.com"
        value={email}
        onChange={(e) => { setEmail(e.target.value); edited("email"); setSent(""); }}
      />
    </Field>
  );

  if (forgot) {
    return (
      <Dialog
        open={authOpen}
        onClose={close}
        title="Reset your password"
      >
        <form method="post" noValidate onSubmit={askForLink}
          className="flex flex-col gap-4 keyboard:gap-3">
          <p className="text-15 text-ink-secondary">
            Enter the email you signed up with. If it has an account, we&apos;ll
            email it a link to choose a new password.
          </p>
          {emailField("send")}
          {formError}
          {sent && (
            <p role="status"
              className="rounded-input bg-success-soft px-3.5 py-3 text-15 leading-snug font-medium text-success-ink">
              {sent}
            </p>
          )}
          <Button ref={submitRef} type="submit" variant="primary" size="lg" className="w-full" loading={busy}>
            {busy ? "Sending…" : sent ? "Send it again" : "Email me a link"}
          </Button>
          <Button type="button" variant="ghost" size="lg" className="w-full" onClick={backToLogin}>
            Back to log in
          </Button>
        </form>
      </Dialog>
    );
  }

  return (
    <Dialog
      open={authOpen}
      onClose={close}
      title={
        // The two words are one run of text, not two flex items: flex items
        // never wrap, and at 200% on a small phone "Shop" ran on under the
        // Close button. Now it wraps under "Thryft".
        <span className="inline-flex items-center gap-2 min-w-0">
          <BrandMark className="size-8 rounded-[11px] shrink-0" />
          <span className="min-w-0">Thryft <span className="text-blue-ink">Shop</span></span>
        </span>
      }
    >
      <div
        className="flex gap-1 p-1 bg-bg-sunken rounded-button mb-5 keyboard:mb-4"
        role="tablist"
        aria-label="Log in or sign up"
      >
        {MODES.map((m) => (
          <button
            key={m.id}
            ref={(el) => { tabRefs.current[m.id] = el; }}
            id={tabId(m.id)}
            type="button"
            role="tab"
            aria-selected={mode === m.id}
            aria-controls={panelId}
            tabIndex={mode === m.id ? 0 : -1}
            onClick={() => switchMode(m.id)}
            onKeyDown={onTabKey}
            className={cn(
              "flex-1 min-h-11 touch:min-h-12 px-2 py-1.5 rounded-[11px] text-sm font-semibold",
              "transition-colors duration-150 cursor-pointer",
              mode === m.id ? "bg-card text-ink shadow-card" : "text-ink-secondary hover:text-ink",
            )}
          >
            {m.label}
          </button>
        ))}
      </div>

      <div role="tabpanel" id={panelId} aria-labelledby={tabId(mode)}>
        {/* method="post" only so that a submit which somehow escaped the
            handler could never put a password in an address. */}
        <form method="post" noValidate onSubmit={submit} onKeyDown={onReturn}
          className="flex flex-col gap-4 keyboard:gap-3">
          {emailField("next")}
          <Field
            label="Password"
            note={signup ? `At least ${MIN_PASSWORD} characters.` : undefined}
            error={errors.password}
          >
            <span className="relative block">
              <Input
                ref={passwordRef}
                name="password"
                type={showPassword ? "text" : "password"}
                autoComplete={signup ? "new-password" : "current-password"}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="go"
                minLength={signup ? MIN_PASSWORD : undefined}
                passwordrules={signup ? `minlength: ${MIN_PASSWORD};` : undefined}
                value={password}
                onChange={(e) => { setPassword(e.target.value); edited("password"); }}
                className="pr-14"
              />
              <button
                type="button"
                aria-label="Show password"
                aria-pressed={showPassword}
                // Pressing the eye must not take the caret out of the field:
                // on a phone that would drop the keyboard mid-word.
                onPointerDown={(e) => {
                  hadCaret.current = document.activeElement === passwordRef.current;
                  e.preventDefault();
                }}
                onClick={() => {
                  setShowPassword((was) => !was);
                  if (hadCaret.current) passwordRef.current?.focus();
                  hadCaret.current = false;
                }}
                className={cn(
                  "absolute inset-y-0 right-0 w-12 grid place-items-center rounded-r-input cursor-pointer",
                  "text-ink-secondary hover:text-ink focus-visible:outline-none",
                  "focus-visible:ring-2 focus-visible:ring-blue/40",
                )}
              >
                {showPassword ? <EyeOff size={20} aria-hidden /> : <Eye size={20} aria-hidden />}
              </button>
            </span>
          </Field>
          {/* Under the field it is about, where people look for it, and
              above the button: with the keyboard up and the text at its
              largest, anything below "Log in" pushes it off the end of the
              little of the dialog still showing. The text is small; the
              tap area is a finger's (hit-48). */}
          {!signup && (
            <button type="button" onClick={toForgot}
              className={cn(
                "hit-48 self-end py-1 text-15 font-semibold text-blue-ink cursor-pointer",
                "underline-offset-2 hover:underline rounded-sm",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue/40",
              )}>
              Forgot password?
            </button>
          )}
          {formError}
          <Button ref={submitRef} type="submit" variant="primary" size="lg" className="w-full" loading={busy}>
            {submitLabel}
          </Button>
          {/* Shown in both modes: these links are the only way to reach the
              policies from the native app, which has no address bar. */}
          <p className="text-13 text-ink-secondary text-center text-balance">
            {signup ? "By creating an account you agree to our " : "See our "}
            <SiteLink path="/terms"
              className="hit-48 underline underline-offset-2 hover:text-ink">terms</SiteLink>
            {" and "}
            <SiteLink path="/privacy-policy"
              className="hit-48 underline underline-offset-2 hover:text-ink">privacy policy</SiteLink>.
          </p>
        </form>
      </div>
    </Dialog>
  );
}
