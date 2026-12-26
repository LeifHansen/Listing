/* Illustration system — the Thryft Shop mascot, one character across every
   empty state and greeting panel. The art lives in frontend/public/brand/;
   the 1200px masters and the designer's placement notes are in
   frontend/assets/thryft-shop-brand-assets/.

   Exports are named for the SLOT each one fills, not for what it draws, so
   re-posing the mascot is a file swap and nothing here changes. Every current
   call site pairs the art with a heading that already carries the meaning, so
   they render decoratively (empty alt + aria-hidden) rather than making a
   screen reader announce the pose before every title. */

import { cn } from "@/lib/utils";

// The 640px WebP shown at 160px, per the brand README: transparent square
// canvas, aspect ratio preserved, and no tile or crop behind the art — the
// coral offset outline is what separates it from the page in both themes.
function Mascot({ pose, className, ...props }) {
  return (
    <img
      src={`/brand/thryft-mascot-${pose}.webp`}
      alt=""
      aria-hidden
      width={160}
      height={160}
      decoding="async"
      className={cn("size-40 object-contain shrink-0", className)}
      {...props}
    />
  );
}

// Home greeting panel.
export function WelcomeIllustration(props) {
  return <Mascot pose="welcome" {...props} />;
}

// The photo drop zone at the top of the sell flow.
export function PhotoUploadIllustration(props) {
  return <Mascot pose="photo-upload" {...props} />;
}

// Every listings empty state — live, unlisted, inactive, sold, logged-out —
// plus the dashboard's recent-listings card. One pose covers them all until
// the brand set grows a second listings-flavoured one.
export function ListingsIllustration(props) {
  return <Mascot pose="listings" {...props} />;
}

// Shop Mode, before the first scan.
export function ShopModeIllustration(props) {
  return <Mascot pose="shop-mode" {...props} />;
}

// Logged-out settings and account states.
export function AccountIllustration(props) {
  return <Mascot pose="account" {...props} />;
}

/* ── The state kit ──────────────────────────────────────────────────────────
   Sixteen more drawings of the same mascot, one per state a phone app has to
   explain: nothing here yet, nothing found, no connection, no camera,
   working on it, done. Art in frontend/public/brand/mobile/ (512px WebP);
   masters, placement notes and the machine-readable map in
   frontend/assets/thryft-shop-brand-assets/mobile/.

   The rules that come with the kit, and are kept here:
   - The drawing never carries the meaning. It is decorative (empty alt,
     aria-hidden) and sits beside a heading and words that say what happened
     and what to do next.
   - Success art is for outcomes the server confirmed — never for a publish
     that timed out or whose outcome is unknown.
   - "Offline" art is not a promise that anything works offline.
   - Motion is short and finite (two breaths while processing, one small
     settle on success) and is switched off under prefers-reduced-motion; it
     is never the progress indicator. The rules are in styles/tokens.css
     under the kit's own class names. */
const STATE_KIT = {
  "onboarding-capture": "onboarding",
  "onboarding-identify": "onboarding",
  "onboarding-publish": "onboarding",
  "empty-inventory": "empty",
  "empty-drafts": "empty",
  "empty-search": "empty",
  "empty-messages": "empty",
  "offline": "recovery",
  "connection-error": "recovery",
  "camera-permission": "recovery",
  "processing-identification": "processing",
  "processing-price-research": "processing",
  "processing-background-removal": "processing",
  "success-published": "success",
  "success-bulk-complete": "success",
  "success-marketplace-connected": "success",
};

export const STATE_ART = Object.freeze(Object.keys(STATE_KIT));

/** One drawing from the state kit, by its file name (see STATE_ART).
 *  144px by default, 240px for onboarding, as the kit recommends; `className`
 *  can set another width (`w-28` for a compact row). It shrinks with its
 *  container and never crops. An unknown name draws nothing. */
export function StateIllustration({ name, className, ...props }) {
  const kind = STATE_KIT[name];
  if (!kind) return null;
  const px = kind === "onboarding" ? 240 : 144;
  return (
    <img
      src={`/brand/mobile/${name}.webp`}
      alt=""
      aria-hidden
      width={px}
      height={px}
      loading="lazy"
      decoding="async"
      className={cn(
        "thryft-mobile-asset",
        kind === "onboarding" && "thryft-mobile-asset--onboarding",
        kind === "processing" && "thryft-mobile-asset--processing",
        kind === "success" && "thryft-mobile-asset--success",
        className,
      )}
      {...props}
    />
  );
}
