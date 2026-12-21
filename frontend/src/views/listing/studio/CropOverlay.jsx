import { useRef } from "react";
import { HANDLES, moveCrop, resizeCrop } from "./cropMath";

/* The crop rectangle on the photo: eight handles to resize it, the inside
   to move it, and the arrow keys for either -- a crop is not a path, so it
   has to work without dragging at all. Nothing is applied here; the crop
   controls' Apply does that.

   It sits inside the photo's transformed box, so it zooms and pans with
   the photo. `rect` and `frame` are canvas pixels; the handles' tap areas
   are sized against `zoom` so they stay 48 px on the screen. */

const NAMES = {
  nw: "Top left corner", n: "Top edge", ne: "Top right corner", e: "Right edge",
  se: "Bottom right corner", s: "Bottom edge", sw: "Bottom left corner", w: "Left edge",
};

// Where each handle sits on the box, as fractions of its width and height.
const AT = {
  nw: [0, 0], n: [0.5, 0], ne: [1, 0], e: [1, 0.5],
  se: [1, 1], s: [0.5, 1], sw: [0, 1], w: [0, 0.5],
};

const KEYS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

export function CropOverlay({ rect, frame, aspect, zoom = 1, onChange, hintId }) {
  const drag = useRef(null);
  const pct = (v, of) => `${(v / of) * 100}%`;
  const hit = 48 / zoom;
  const knob = 16 / zoom;

  // Canvas pixels per screen pixel, read off the photo as it is drawn now.
  const scaleOf = (el) => {
    const box = el.closest("[data-photo]")?.getBoundingClientRect();
    return box && box.width ? frame.w / box.width : 1;
  };

  const start = (e, handle) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch { /* no capture */ }
    drag.current = { id: e.pointerId, handle, x: e.clientX, y: e.clientY, rect, k: scaleOf(e.currentTarget) };
  };
  const move = (e) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    e.stopPropagation();
    const dx = (e.clientX - d.x) * d.k;
    const dy = (e.clientY - d.y) * d.k;
    onChange(d.handle === "move"
      ? moveCrop(d.rect, dx, dy, frame)
      : resizeCrop(d.rect, d.handle, dx, dy, frame, aspect));
  };
  const end = (e) => {
    if (drag.current?.id === e.pointerId) drag.current = null;
  };

  // One per cent of the frame per press; five with Shift.
  const key = (e, handle) => {
    const dir = KEYS[e.key];
    if (!dir) return;
    e.preventDefault();
    const step = Math.max(1, Math.round(frame.w / 100)) * (e.shiftKey ? 5 : 1);
    onChange(handle === "move"
      ? moveCrop(rect, dir[0] * step, dir[1] * step, frame)
      : resizeCrop(rect, handle, dir[0] * step, dir[1] * step, frame, aspect));
  };


  return (
    <div data-crop data-focus-home="crop" className="absolute inset-0">
      <div
        className="absolute"
        style={{
          left: pct(rect.x, frame.w), top: pct(rect.y, frame.h),
          width: pct(rect.w, frame.w), height: pct(rect.h, frame.h),
        }}
      >
        {/* The box: dims everything outside it, and moves when dragged. */}
        <button
          type="button" data-crop aria-label="Crop area" aria-describedby={hintId}
          className="absolute inset-0 cursor-move touch-none outline-none rounded-none border-white focus-visible:ring-4 focus-visible:ring-white/70"
          style={{ borderWidth: 2 / zoom, boxShadow: "0 0 0 4000px rgb(16 17 20 / 0.5)" }}
          onPointerDown={(e) => start(e, "move")}
          onPointerMove={(e) => move(e)}
          onPointerUp={(e) => end(e)}
          onPointerCancel={(e) => end(e)}
          onKeyDown={(e) => key(e, "move")}
        />
        {HANDLES.map((h) => (
          <button
            key={h} type="button" data-crop aria-label={NAMES[h]} aria-describedby={hintId}
            className="absolute grid place-items-center touch-none outline-none group"
            style={{
              left: `calc(${AT[h][0] * 100}% - ${hit / 2}px)`,
              top: `calc(${AT[h][1] * 100}% - ${hit / 2}px)`,
              width: hit, height: hit,
              cursor: `${{ nw: "nwse", se: "nwse", ne: "nesw", sw: "nesw", n: "ns", s: "ns", e: "ew", w: "ew" }[h]}-resize`,
            }}
            onPointerDown={(e) => start(e, h)}
            onPointerMove={(e) => move(e)}
            onPointerUp={(e) => end(e)}
            onPointerCancel={(e) => end(e)}
            onKeyDown={(e) => key(e, h)}
          >
            <span
              aria-hidden
              className="block rounded-full bg-white border-ink shadow-card group-focus-visible:ring-4 group-focus-visible:ring-white/70"
              style={{ width: knob, height: knob, borderWidth: 2 / zoom }}
            />
          </button>
        ))}
      </div>
    </div>
  );
}
