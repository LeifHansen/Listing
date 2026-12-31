import { useSyncExternalStore } from "react";

/* Which shape the photo studio takes.

     "phone"       a phone held upright: the studio fills the screen, with
                   Cancel and Save in a bar across the top and the tools in
                   a rail along the bottom, above the home indicator.
     "phone-wide"  a phone on its side: the same studio, with the tools in
                   a column beside the photo -- 390 px of height has no room
                   for a rail under it.
     "desk"        everything else: the dialog it has always been.

   Chosen in script rather than by CSS alone because the two shapes are
   different trees, not one tree restyled: only one set of controls is ever
   mounted, so a screen reader never meets a button twice. The width matches
   the Dialog's `max-sm` breakpoint (40rem), which is what makes its
   `fullOnMobile` presentation apply. Without matchMedia (jsdom, very old
   engines) it is "desk", so tests and desktops keep the dialog's DOM. */

const PHONE = "(max-width: 39.99rem)";
const PHONE_WIDE = "(pointer: coarse) and (orientation: landscape) and (max-height: 31.25rem)";

function media(query) {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  return window.matchMedia(query);
}

export function readStudioLayout() {
  if (media(PHONE_WIDE)?.matches) return "phone-wide";
  if (media(PHONE)?.matches) return "phone";
  return "desk";
}

function subscribe(onChange) {
  const lists = [PHONE, PHONE_WIDE].map(media).filter(Boolean);
  for (const list of lists) list.addEventListener?.("change", onChange);
  return () => {
    for (const list of lists) list.removeEventListener?.("change", onChange);
  };
}

export function useStudioLayout() {
  return useSyncExternalStore(subscribe, readStudioLayout, () => "desk");
}
