import { useCallback, useLayoutEffect, useRef, useState } from "react";
import {
  FITTED, clampView, fitRect, panBy as panView, transformOf, zoomAbout,
} from "./viewMath";

/* The stage's view of the photo: fitted, then zoomed and panned.

   The view lives in a ref and is written straight to the photo's style:
   a pinch sends a move event per frame, and re-rendering the studio for
   each one would stutter. React hears the zoom level only when a gesture
   ends or a button is pressed (`zoom`), which is all the controls need --
   Fit and Zoom out are off at 1x, the crop handles scale against it.

   `stage` is the stage element (a callback-ref state, so a studio that
   changes shape re-measures its new stage); `photoRef` the element the
   transform goes on; `frame` the canvas's size in pixels. */
export function useStudioViewport(stage, photoRef, frame, { pad = 0, resetKey } = {}) {
  const [size, setSize] = useState({ w: 0, h: 0 });
  const viewRef = useRef(FITTED);
  const [zoom, setZoom] = useState(1);

  useLayoutEffect(() => {
    if (!stage) return undefined;
    const measure = () => setSize((s) => (
      s.w === stage.clientWidth && s.h === stage.clientHeight
        ? s : { w: stage.clientWidth, h: stage.clientHeight }));
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [stage]);

  const fit = fitRect(size.w, size.h, frame.w, frame.h, pad);
  // The gesture code runs outside render and reads the latest of both.
  const fitRef = useRef(fit);
  const sizeRef = useRef(size);
  useLayoutEffect(() => {
    fitRef.current = fit;
    sizeRef.current = size;
  });

  const apply = useCallback(() => {
    if (photoRef.current) photoRef.current.style.transform = transformOf(viewRef.current);
  }, [photoRef]);

  const set = useCallback((next, { commit = false } = {}) => {
    viewRef.current = next;
    apply();
    if (commit) setZoom(next.scale);
  }, [apply]);

  // A new photo, a new frame (rotate, crop) or a new margin round it:
  // fitted again, rather than left zoomed into a corner that may not exist.
  // The zoom React shows is reset during render, the transform just after.
  const signature = `${resetKey}|${frame.w}x${frame.h}|${pad}`;
  const [seen, setSeen] = useState(signature);
  if (seen !== signature) {
    setSeen(signature);
    setZoom(1);
  }
  useLayoutEffect(() => {
    viewRef.current = FITTED;
    apply();
  }, [signature, apply]);

  // A stage that changes size -- a tray opening under the photo, the phone
  // turning -- keeps the zoom, held inside the new stage's limits: opening
  // the Brush tray to change brush threw away the zoom it was wanted for.
  useLayoutEffect(() => {
    viewRef.current = clampView(viewRef.current, fitRef.current, size.w, size.h);
    apply();
  }, [size.w, size.h, apply]);

  // Stage coordinates from a point on the screen.
  const local = useCallback((clientX, clientY) => {
    const box = stage?.getBoundingClientRect();
    return box ? [clientX - box.left, clientY - box.top] : [0, 0];
  }, [stage]);

  const zoomAt = useCallback((clientX, clientY, factor, opts) => {
    const [px, py] = local(clientX, clientY);
    const s = sizeRef.current;
    set(zoomAbout(viewRef.current, fitRef.current, s.w, s.h, px, py, factor), opts);
  }, [local, set]);

  /** Zoom about the middle of the stage: the buttons and the keys. */
  const zoomBy = useCallback((factor) => {
    const s = sizeRef.current;
    set(zoomAbout(viewRef.current, fitRef.current, s.w, s.h, s.w / 2, s.h / 2, factor),
      { commit: true });
  }, [set]);

  const panBy = useCallback((dx, dy, opts) => {
    const s = sizeRef.current;
    set(panView(viewRef.current, fitRef.current, s.w, s.h, dx, dy), opts);
  }, [set]);

  const fitView = useCallback(() => set(FITTED, { commit: true }), [set]);

  /** The end of a gesture: tell React where the view came to rest. */
  const settle = useCallback(() => {
    const s = sizeRef.current;
    set(clampView(viewRef.current, fitRef.current, s.w, s.h), { commit: true });
  }, [set]);

  return { fit, zoom, zoomAt, zoomBy, panBy, fitView, settle, apply };
}
