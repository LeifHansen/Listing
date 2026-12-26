import { useMemo, useSyncExternalStore } from "react";

// The part of the page that is actually on the screen, while it differs
// from the box a fixed element is drawn in. On iOS the keyboard covers the
// page without making it shorter, and a page that is even slightly wider
// than the phone is laid out wider than the glass, so a layer pinned to the
// "bottom" ends below the bottom of the glass and one pinned to the sides
// runs off both of them: on a 320px phone the confirm's Delete and Cancel
// were cut off by 9px, and at 200% text the editor is 447px wide with the
// glass showing 52 to 372 of it.
//
// While they differ, a layer that takes the returned style is laid over the
// visible part instead (and, since that already leaves the keyboard out, the
// keyboard inset inside it is 0). When they agree -- on a desktop, and in
// every ordinary case -- there is no style and the layer keeps its classes.
function visibleFrameKey() {
  const vv = window.visualViewport;
  if (!vv) return "";
  const same = vv.offsetTop === 0 && vv.offsetLeft === 0
    && Math.abs(vv.height - window.innerHeight) < 1 && Math.abs(vv.width - window.innerWidth) < 1;
  return same ? "" : [vv.offsetTop, vv.offsetLeft, vv.width, vv.height].join(",");
}

function watchVisibleFrame(changed) {
  const vv = window.visualViewport;
  if (!vv) return () => {};
  vv.addEventListener("resize", changed);
  vv.addEventListener("scroll", changed);
  window.addEventListener("resize", changed);
  return () => {
    vv.removeEventListener("resize", changed);
    vv.removeEventListener("scroll", changed);
    window.removeEventListener("resize", changed);
  };
}

const watchNothing = () => () => {};
const noFrame = () => "";

/** The style that lays a fixed layer over the visible part of the page, or
 *  undefined while that is the whole layout viewport. Watches only while
 *  `active`. */
export function useVisibleFrame(active) {
  const key = useSyncExternalStore(
    active ? watchVisibleFrame : watchNothing,
    active ? visibleFrameKey : noFrame,
    noFrame,
  );
  return useMemo(() => {
    if (!key) return undefined;
    const [top, left, width, height] = key.split(",").map(Number);
    return { top, left, width, height, right: "auto", bottom: "auto", "--keyboard-inset": "0px" };
  }, [key]);
}
