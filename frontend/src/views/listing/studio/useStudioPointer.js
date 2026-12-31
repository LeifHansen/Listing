import { useEffect, useRef } from "react";

/* One input path for mouse, pen and finger: Pointer Events on the stage.

   It replaces six mouse and touch listeners on the canvas that treated
   every touch as paint: a swipe meant to move the photo painted, a pinch
   painted with its first finger, and a touch the system took back (an
   incoming call, an edge swipe, palm rejection) left half a stroke behind.

   The rules:
     - one pointer with a brush chosen paints;
     - one pointer with any other tool moves the photo (when zoomed in);
     - a second pointer is never paint: the stroke in progress is taken
       back and the two fingers pinch and pan instead, and the finger left
       down when the pinch ends does nothing until it lifts;
     - a cancelled pointer takes its stroke back;
     - anything that starts on the crop rectangle is the crop's own.

   `handlers` is read through a ref, so the listeners are added once per
   stage element and always call the latest code. */
export function useStudioPointer(stage, handlers) {
  const ref = useRef(handlers);
  useEffect(() => { ref.current = handlers; });

  useEffect(() => {
    if (!stage) return undefined;
    const pointers = new Map();
    let gesture = null;     // "stroke" | "pan" | "pinch" | "spent"
    let last = null;

    const pair = () => {
      const [a, b] = [...pointers.values()];
      return { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    };

    const down = (e) => {
      const h = ref.current;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      if (e.target?.closest?.("[data-crop]")) return;
      if (!h.enabled()) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      try { stage.setPointerCapture?.(e.pointerId); } catch { /* an engine without capture */ }
      if (e.cancelable) e.preventDefault();
      if (pointers.size === 2) {
        if (gesture === "stroke") h.abortStroke();
        gesture = "pinch";
        last = pair();
        return;
      }
      if (pointers.size > 2) return;
      // A tap that only ends something (Compare) paints nothing.
      if (h.tap?.()) { gesture = "spent"; return; }
      if (h.tool() === "brush") {
        gesture = "stroke";
        h.strokeStart(e);
      } else {
        gesture = "pan";
        last = { x: e.clientX, y: e.clientY };
      }
    };

    const move = (e) => {
      if (!pointers.has(e.pointerId)) return;
      const h = ref.current;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (gesture === "pinch" && pointers.size >= 2) {
        const now = pair();
        h.pinch(now.dist / last.dist, now.x, now.y, now.x - last.x, now.y - last.y);
        last = now;
      } else if (gesture === "stroke") {
        // Every point the device reported since the last event, so a fast
        // stroke is as smooth as the hardware allows.
        const batch = e.getCoalescedEvents?.();
        h.strokeMove(batch && batch.length ? batch : [e]);
      } else if (gesture === "pan") {
        h.pan(e.clientX - last.x, e.clientY - last.y);
        last = { x: e.clientX, y: e.clientY };
      }
    };

    const finish = (e, cancelled) => {
      if (!pointers.delete(e.pointerId)) return;
      const h = ref.current;
      if (gesture === "stroke") {
        if (cancelled) h.abortStroke(); else h.strokeEnd();
        gesture = "spent";
      } else if (gesture === "pinch" && pointers.size < 2) {
        h.gestureEnd();
        gesture = "spent";
      } else if (gesture === "pan" && !pointers.size) {
        h.gestureEnd();
      }
      if (!pointers.size) gesture = null;
    };
    const up = (e) => finish(e, false);
    const cancel = (e) => finish(e, true);

    stage.addEventListener("pointerdown", down);
    stage.addEventListener("pointermove", move);
    stage.addEventListener("pointerup", up);
    stage.addEventListener("pointercancel", cancel);
    return () => {
      stage.removeEventListener("pointerdown", down);
      stage.removeEventListener("pointermove", move);
      stage.removeEventListener("pointerup", up);
      stage.removeEventListener("pointercancel", cancel);
    };
  }, [stage]);
}
