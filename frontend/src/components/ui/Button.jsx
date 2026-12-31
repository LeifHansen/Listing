import { forwardRef, useCallback } from "react";
import { cva } from "class-variance-authority";
import { motion } from "framer-motion";
import { Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { TipText, useTip } from "./fields";

// Sizes are two things at once: what the button looks like with a mouse, and
// what a finger needs. With a mouse they are what they have always been (36,
// 44 and 48px). Under `touch:` (a phone, or any screen whose pointer is a
// finger) every one of them is a 48px target: md and the icon button are
// drawn at 48, and the two small ones are drawn at 44 with `hit-48` growing
// the area that takes the tap to 48 -- so a row of small buttons stays a row.
//
// Heights are fixed because a row of buttons has to line up, and they are
// let go under `bigtext:` (the OS text size at 130% or more), where a label
// may need a second line more than the row needs to be even.
const buttonVariants = cva(
  [
    "inline-flex items-center justify-center gap-2 font-semibold select-none",
    "whitespace-nowrap transition-shadow duration-150 cursor-pointer",
    // Disabled is said three ways, none of them colour alone: faded, flat
    // (no shadow to press), and dead to the pointer.
    "disabled:opacity-50 disabled:pointer-events-none disabled:shadow-none",
    "[&_svg]:size-[1.1em] [&_svg]:shrink-0",
    "bigtext:h-auto bigtext:whitespace-normal bigtext:py-2 bigtext:text-balance",
  ],
  {
    variants: {
      variant: {
        primary: "bg-blue text-on-accent rounded-full shadow-card hover:shadow-card-hover hover:bg-blue-strong",
        secondary: "bg-card text-ink border border-line-strong rounded-button shadow-card hover:shadow-card-hover hover:border-line-control",
        ghost: "text-ink-secondary rounded-button hover:bg-bg-sunken hover:text-ink",
        soft: "bg-blue-soft text-blue-ink rounded-button hover:shadow-card",
        danger: "bg-error-soft text-error-ink rounded-button hover:shadow-card",
        // -solid, not the logo teal: white on the teal is 3.3:1.
        success: "bg-success-solid text-on-accent rounded-full shadow-card hover:shadow-card-hover",
      },
      size: {
        sm: "h-9 px-3.5 text-13 hit-48 touch:h-11 touch:px-4 bigtext:min-h-11",
        md: "h-11 px-5 text-sm touch:h-12 bigtext:min-h-12",
        lg: "h-12 px-6 text-15 touch:h-13 bigtext:min-h-13",
        icon: "size-11 rounded-button touch:size-12",
        iconSm: "size-9 rounded-[12px] hit-48 touch:size-11",
      },
    },
    defaultVariants: { variant: "secondary", size: "md" },
  },
);

// ActionButton — the app's one button. Tiny lift on hover, soft press.
//
// `disabledReason`: why a disabled button cannot be pressed right now ("10
// views saved — delete one to make room"). A disabled button is dead to the
// pointer and skipped by the keyboard, so a reason in its `title` could not
// be read by anyone -- not even with a mouse. With a reason the button is
// only marked disabled (aria-disabled): it can be focused and pressed, a
// press opens the reason beside it instead of doing anything, and a screen
// reader hears the reason as its description. It is the same element either
// way, so a button that becomes enabled keeps its focus.
export const Button = forwardRef(function Button(
  { className, variant, size, loading, children, disabled, disabledReason, onClick, ...props },
  ref,
) {
  const explains = !!disabledReason && !!disabled && !loading;
  const reason = explains ? disabledReason : null;
  const { trigger, bubble, open, place, textId, toggle, hover } = useTip(reason);
  const setRef = useCallback((node) => {
    trigger.current = node;
    if (typeof ref === "function") ref(node);
    else if (ref) ref.current = node;
  }, [ref, trigger]);
  const describedBy = [props["aria-describedby"], explains && textId]
    .filter(Boolean).join(" ") || undefined;
  return (
    <>
      <motion.button
        ref={setRef}
        type="button"
        whileHover={explains ? undefined : { y: -1 }}
        whileTap={explains ? undefined : { scale: 0.97 }}
        transition={{ duration: 0.15, ease: "easeOut" }}
        className={cn(buttonVariants({ variant, size }),
          explains && "opacity-50 shadow-none cursor-help", className)}
        disabled={explains ? undefined : (disabled || loading)}
        aria-disabled={explains || undefined}
        aria-expanded={explains ? open : undefined}
        aria-busy={loading || undefined}
        {...props}
        aria-describedby={describedBy}
        {...(explains ? hover : null)}
        onClick={explains
          ? (e) => { e.preventDefault(); toggle(); }
          : onClick}
      >
        {loading && <Loader2 className="animate-spin" aria-hidden />}
        {children}
      </motion.button>
      <TipText text={reason} textId={textId} open={open} place={place} bubble={bubble} />
    </>
  );
});
