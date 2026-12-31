import { useSyncExternalStore } from "react";

/* Whether the phone's text size is at 130% or more: lib/textScale.js marks
 * <html> with data-bigtext, and the `bigtext:` variant styles by it. This is
 * the same fact for the places that decide something in script rather than
 * in a class -- the review step's footer, which stops pinning itself over a
 * screen that large type has already filled. */

function subscribe(onChange) {
  const watch = new MutationObserver(onChange);
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-bigtext"] });
  return () => watch.disconnect();
}

const now = () => document.documentElement.hasAttribute("data-bigtext");

export function useBigText() {
  return useSyncExternalStore(subscribe, now, () => false);
}
