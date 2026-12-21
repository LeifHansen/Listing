import { useRef, useState } from "react";
import { Eye, EyeOff } from "lucide-react";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/fields";

/* A password box with a "Show password" eye, for the forms that set or
 * check one outside the sign-in dialog (a new password from a reset link,
 * changing it in Account settings). The same behaviour as the dialog's own:
 * a 48px target, aria-pressed for its state, and pressing it never takes the
 * caret out of the field, which on a phone would drop the keyboard mid-word.
 *
 * Goes inside a <Field>, which wires the label and any error to the input.
 */
export function PasswordInput({ ref, className, ...props }) {
  const [shown, setShown] = useState(false);
  const own = useRef(null);
  const hadCaret = useRef(false);
  const setRef = (el) => {
    own.current = el;
    if (typeof ref === "function") ref(el);
    else if (ref) ref.current = el;
  };
  return (
    <span className="relative block">
      <Input
        ref={setRef}
        type={shown ? "text" : "password"}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        className={cn("pr-14", className)}
        {...props}
      />
      <button
        type="button"
        aria-label="Show password"
        aria-pressed={shown}
        onPointerDown={(e) => {
          hadCaret.current = document.activeElement === own.current;
          e.preventDefault();
        }}
        onClick={() => {
          setShown((was) => !was);
          if (hadCaret.current) own.current?.focus();
          hadCaret.current = false;
        }}
        className={cn(
          "absolute inset-y-0 right-0 w-12 grid place-items-center rounded-r-input cursor-pointer",
          "text-ink-secondary hover:text-ink focus-visible:outline-none",
          "focus-visible:ring-2 focus-visible:ring-blue/40",
        )}
      >
        {shown ? <EyeOff size={20} aria-hidden /> : <Eye size={20} aria-hidden />}
      </button>
    </span>
  );
}
