import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { motion } from "framer-motion";
import { Plus, X, Loader2, Scissors, Video as VideoIcon } from "lucide-react";
import { cn, mediaUrl } from "@/lib/utils";
import { api, isPhotoFile, isVideoFile, PHOTO_ACCEPT, VIDEO_ACCEPT } from "@/lib/api";
import { useApp } from "@/store";
import { useToast } from "@/components/ui/Toaster";
import { Button } from "@/components/ui/Button";
import { Section } from "./Section";
import { PhotoTile } from "./PhotoTile";
import { PhotoOptionsDialog } from "./PhotoOptionsDialog";
import { useDragReorder, moved } from "./useDragReorder";
import { MAX_PHOTOS, MAX_VIDEOS } from "./blockers";

/* The editor's photos card: the grid of photo tiles, adding and reordering
   them, and the listing's one video. Presentational like the other workflow
   cards (see cards.jsx, which re-exports it); all state lives in
   useListingForm, passed down as `w`. */

// Fallback strip for an imported listing whose photos couldn't be copied into
// app storage yet (opening the listing normally imports them automatically,
// making them fully editable). Read-only: ebayimg URLs never enter the editor.
function EbayPhotos({ urls }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-3 sm:grid-cols-4 lg:grid-cols-6 gap-3">
        {urls.map((url, i) => (
          <div key={url + i} className="rounded-tile overflow-hidden bg-bg-sunken aspect-square">
            <img src={url} alt="" loading="lazy" className="size-full object-cover" />
          </div>
        ))}
      </div>
    </div>
  );
}

// Is this drag carrying files from the desktop, rather than something dragged
// from inside the page? The tiles hold <img>, which browsers make draggable on
// their own, so without this an internal drag lights up the drop state. Shared
// by both media cards — two copies that could disagree about what a drop is
// would be two bugs.
const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes("Files");

const NO_QUEUE = () => () => {};
const NO_OUTCOMES = {};

// What a move says, to a screen reader and in the options dialog. A move
// nobody announces is, for someone who cannot see the grid, a button that
// did nothing.
const movedMessage = (to, total) => (to === 0
  ? `Moved to position 1 of ${total}: it's the main photo now.`
  : `Moved to position ${to + 1} of ${total}.`);

export function PhotosCard({ w, onEdit, onDelete, onRemoveVideo }) {
  const formImages = w.form.images || [];
  const { toast } = useToast();
  // Which photos the device queue cut this session (lib/bgRemoval/queue). A
  // cutout is only ever judged by eye, so the cut ones carry a mark and
  // their options offer the photo as shot. Only cuts made by this app since
  // it opened are known: the server does not say which stored photos are
  // cutouts (yet).
  const { cutoutQueue } = useApp() || {};
  const outcomes = useSyncExternalStore(
    cutoutQueue?.subscribe || NO_QUEUE,
    () => cutoutQueue?.getState?.().outcomes || NO_OUTCOMES,
    () => NO_OUTCOMES,
  );
  const isCut = (name) => outcomes[`${w.sessionId}/${name}`]?.state === "cut";

  // What the last move (or the options dialog) said. Saying the same words
  // twice in a row has to change the text, or a live region stays silent.
  const [said, setSaid] = useState("");
  const say = (msg) => setSaid((s) => (s === msg ? `${msg}\u00a0` : msg));

  // Carry a photo from one slot to another — a drop, an arrow key on a
  // focused tile, or a button in the options dialog. Goes through
  // reorderImages, which persists the order and rolls the card back if the
  // server refuses.
  const moveTo = (from, to) => {
    const imgs = w.form.images || [];
    const next = moved(imgs, from, to);
    if (next === imgs) return;
    w.reorderImages(next);
    say(movedMessage(to, imgs.length));
  };
  const { drag, tileProps, wasDrag } = useDragReorder({
    count: formImages.length, onMove: moveTo,
  });
  // While a photo is lifted the grid shows the order it WOULD have if it
  // were dropped here, and the lifted photo itself rides under the pointer
  // as a ghost. The slots stay put; the tiles animate between them.
  const shownImages = drag ? moved(formImages, drag.from, drag.over) : formImages;

  // ---------- one photo's options ----------
  // Held by name, with the listing it belongs to: the dialog follows the
  // photo as it moves, and closes if the photo is gone. Photo names repeat
  // from one listing to the next (img_000.jpg), so a name alone could
  // reopen the dialog on another listing's photo.
  const [options, setOptions] = useState(null);
  const optionsAt = options && options.sessionId === w.sessionId
    ? formImages.indexOf(options.name) : -1;
  const [restoring, setRestoring] = useState(false);
  const grid = useRef(null);
  const openOptions = (name) => {
    setSaid("");
    setOptions({ name, sessionId: w.sessionId });
  };
  // What the dialog last said goes with it: left in the grid's live region
  // it would be read out a second time as the dialog closed.
  const closeOptions = () => { setOptions(null); setSaid(""); };

  // After a delete the photo's buttons are gone, and the focus with them.
  // It goes to the photo that took the slot (or the new last one), so a
  // keyboard or screen-reader user is not left at the top of the page.
  const focusSlotSoon = (slot) => requestAnimationFrame(() => {
    const photos = grid.current?.querySelectorAll("[data-photo-tile] > button:first-child");
    if (photos?.length) photos[Math.min(slot, photos.length - 1)].focus();
  });
  const deleteAt = (name, slot) => {
    onDelete(name);
    focusSlotSoon(slot);
  };

  // "Use the photo as shot": the server puts back the upload as it came off
  // the camera (or the copy taken before the first edit), the same route as
  // the studio's Restore original.
  const restoreAsShot = async (name) => {
    setRestoring(true);
    try {
      const fd = new FormData();
      fd.append("session_id", w.sessionId);
      fd.append("name", name);
      await api("/api/image/restore-original", { method: "POST", body: fd });
      w.bumpImageVersion?.(name);
      cutoutQueue?.noteRestored?.(w.sessionId, name);
      say("Back to the photo as shot.");
    } catch (e) {
      say(`Couldn't go back to the photo as shot: ${e.message}`);
    } finally {
      setRestoring(false);
    }
  };

  // ---------- drop photos straight onto the grid ----------
  // Files dragged from the desktop land here. Gated on the "Files" type so an
  // internal drag — the tiles hold <img>, which browsers make draggable on
  // their own — can't be mistaken for an upload and light up the drop state.
  const [fileDrag, setFileDrag] = useState(false);
  // dragenter/dragleave fire per element as the pointer crosses tiles inside
  // the grid, so a plain boolean flickers. Counting entries against leaves
  // keeps the highlight steady until the pointer really leaves.
  const dragDepth = useRef(0);
  const onFileDragEnter = (e) => {
    if (w.addingPhotos || !hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current += 1;
    setFileDrag(true);
  };
  const onFileDragOver = (e) => {
    if (w.addingPhotos || !hasFiles(e)) return;
    e.preventDefault();  // without this the browser opens the dropped file
    e.dataTransfer.dropEffect = "copy";
  };
  const onFileDragLeave = (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (!dragDepth.current) setFileDrag(false);
  };
  // A drag that ends anywhere else — dropped on the desktop, or cancelled with
  // Escape — never sends this grid a dragleave, so the highlight would stay lit
  // until the next drag. The window hears about both.
  useEffect(() => {
    if (!fileDrag) return undefined;
    const clear = () => { dragDepth.current = 0; setFileDrag(false); };
    window.addEventListener("dragend", clear);
    window.addEventListener("drop", clear);
    return () => {
      window.removeEventListener("dragend", clear);
      window.removeEventListener("drop", clear);
    };
  }, [fileDrag]);

  const onFileDrop = (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current = 0;
    setFileDrag(false);
    if (w.addingPhotos) return;
    // Only images: a stray PDF or folder would otherwise ride along to the
    // uploader and come back as a server-side error. isPhotoFile checks the
    // extension as well as the MIME type -- HEIC/HEIF routinely arrive with
    // an EMPTY type on iOS and Windows, so a MIME-only filter silently threw
    // away every photo an iPhone offered.
    addPhotos(Array.from(e.dataTransfer.files || []));
  };

  // One way in for both the drop above and the file picker below, so what
  // counts as a photo cannot differ between them -- the picker used to hand
  // EVERYTHING to the server, including the PDF the drop had refused. And
  // nothing is refused in silence: a photo that does not appear leaves a
  // screen indistinguishable from one where the button did nothing.
  const addPhotos = (files) => {
    const usable = files.filter(isPhotoFile);
    const rejected = files.filter((f) => !isPhotoFile(f));
    if (rejected.length) {
      const names = rejected.slice(0, 3).map((f) => f.name || "that file").join(", ");
      const more = rejected.length > 3 ? ` and ${rejected.length - 3} more` : "";
      toast(`${names}${more} ${rejected.length === 1 ? "isn't" : "aren't"} a photo `
        + "we can use — pick JPEG, PNG, HEIC or WebP images.", { kind: "warning" });
    }
    // The same ceiling the publish check enforces, applied where the photos
    // come in: eBay takes MAX_PHOTOS, and adding past it only produced a
    // listing that was blocked the moment it was saved.
    const room = Math.max(0, MAX_PHOTOS - formImages.length);
    if (usable.length > room) {
      toast(room
        ? `eBay allows ${MAX_PHOTOS} photos on a listing, so only the first ${room} of those were added.`
        : `This listing already has eBay's maximum of ${MAX_PHOTOS} photos.`,
        { kind: "warning" });
    }
    if (room && usable.length) w.addImages(usable.slice(0, room));
  };

  const ebayUrls = w.form.image_urls || [];
  const fromEbay = (w.form.source || "") === "ebay" && !formImages.length;

  return (
    <Section
      id="photos" title="Photos"
      hint={fromEbay
        ? "The photos on your live eBay listing"
        : "Drop more photos anywhere in here. The first photo is your eBay main image. Tap a photo to clean up, crop or rotate it; the bin removes it, and ⋯ moves it or makes it the main photo"}
      state={w.completion.photos} flagged={w.fixTarget === "photos"}
    >
      {fromEbay ? <EbayPhotos urls={ebayUrls} /> : (
      <div
        ref={grid}
        className={cn(
          // Two across on a phone narrower than 26rem: each tile carries two
          // corner buttons with a 48px tap each, and below about 100px a
          // tile has no room left between them for the photo's own tap.
          // From there up the grid is what it was -- except under a finger
          // on a wide screen (a tablet on its side, a 13-inch one upright).
          // There the editor's photo column is narrow, the tiles came out
          // 68-90px, and the two finger-sized buttons ran into each other
          // (on the 13-inch one upright, drawn over each other). One column
          // fewer gives them their room back.
          "grid grid-cols-2 min-[26rem]:grid-cols-3 sm:grid-cols-4 lg:grid-cols-3 xl:grid-cols-4",
          "touch:lg:grid-cols-2 touch:xl:grid-cols-3",
          "gap-3 rounded-tile",
          // The whole grid takes the drop, not just the tile at the end — a
          // seller aiming at their photos shouldn't have to hit a small target.
          fileDrag && "outline outline-2 outline-blue outline-offset-4 bg-blue-soft/40",
        )}
        onDragEnter={onFileDragEnter}
        onDragOver={onFileDragOver}
        onDragLeave={onFileDragLeave}
        onDrop={onFileDrop}
      >
        {shownImages.map((name, slot) => (
          // `layout` carries a tile to its new slot instead of teleporting
          // it, both during the drag preview and when the order is committed.
          <motion.div
            key={name}
            layout
            transition={{ layout: { duration: 0.18, ease: "easeOut" } }}
            className="min-w-0"
          >
            <PhotoTile
              sessionId={w.sessionId}
              name={name}
              index={slot}
              total={formImages.length}
              version={w.imageVersions[name] || w.imageBase}
              onEdit={() => onEdit(name)}
              onDelete={() => deleteAt(name, slot)}
              onOptions={() => openOptions(name)}
              // The handlers belong to the SLOT, not the photo: the gesture
              // began on slot N and keeps reporting there, whichever photo
              // the preview has since put in it.
              dragProps={tileProps(slot)}
              lifted={!!drag && name === formImages[drag.from]}
              wasDrag={wasDrag}
              cut={isCut(name)}
            />
          </motion.div>
        ))}
        {drag && createPortal(
          <div
            aria-hidden
            className="fixed z-50 pointer-events-none rounded-tile overflow-hidden
              shadow-float ring-2 ring-blue scale-105"
            style={{
              left: drag.rect.left + drag.dx, top: drag.rect.top + drag.dy,
              width: drag.rect.width, height: drag.rect.height,
            }}
          >
            <img
              src={`${mediaUrl(w.sessionId, formImages[drag.from])}?v=${
                w.imageVersions[formImages[drag.from]] || w.imageBase}`}
              alt="" className="size-full object-cover" draggable={false}
            />
          </div>,
          document.body,
        )}
        {/* Add more photos — optimizes + appends to this listing. */}
        <label className={cn(
          "relative rounded-tile border-2 border-dashed border-line bg-bg-sunken/40 aspect-square",
          "grid place-items-center cursor-pointer text-ink-secondary transition-colors duration-150",
          "hover:border-blue/50 hover:text-blue-ink",
          fileDrag && "border-blue text-blue-ink bg-blue-soft",
          w.addingPhotos && "pointer-events-none opacity-70",
        )}>
          <input
            type="file" accept={PHOTO_ACCEPT} multiple className="sr-only"
            disabled={w.addingPhotos}
            onChange={(e) => {
              // Copied before the input is cleared: `value = ""` empties this
              // very FileList, so anything that reads it later reads nothing.
              addPhotos(Array.from(e.target.files || []));
              e.target.value = "";
            }}
          />
          <span className="flex flex-col items-center gap-1 text-12 font-semibold">
            {w.addingPhotos
              ? <Loader2 size={20} className="animate-spin" aria-hidden />
              : <Plus size={20} aria-hidden />}
            {w.addingPhotos ? (w.addingStatus || "Adding…") : fileDrag ? "Drop to add" : "Add photos"}
          </span>
        </label>
        {/* The video is one more tile at the end of the grid, not a card of
            its own: it is one more thing shot of the item. What it needs
            saying (eBay's wait, eBay's refusal) goes in a caption row under
            the grid -- see VideoCaption. */}
        <VideoTile w={w} />
      </div>
      )}
      {!fromEbay && formImages.length > 0 && (
        // Said where it can be read. The same words used to be in the
        // card's hover tip only, which a phone never shows.
        <p className="mt-3 text-13 text-ink-secondary">
          Tap a photo to edit it. Press and hold to drag it, or use ⋯ to move it.
          {formImages.some(isCut) && (
            <>
              {" "}
              <Scissors size={13} className="inline -mt-0.5" aria-hidden />
              {" "}marks a photo whose background was removed on this device: check
              it, and use ⋯ to go back to the photo as shot.
            </>
          )}
        </p>
      )}
      {!fromEbay && <VideoCaption w={w} onRemove={onRemoveVideo} />}
      {/* Drag and arrow-key moves, read out. The options dialog has a line
          of its own: while it is open this one is behind it, inert. */}
      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {optionsAt >= 0 ? "" : said}
      </p>
      <PhotoOptionsDialog
        open={optionsAt >= 0}
        onClose={closeOptions}
        sessionId={w.sessionId}
        name={optionsAt >= 0 ? options.name : null}
        version={optionsAt >= 0 ? (w.imageVersions[options.name] || w.imageBase) : 0}
        index={Math.max(0, optionsAt)}
        total={formImages.length}
        status={said}
        cut={optionsAt >= 0 && isCut(options.name)}
        restoring={restoring}
        onMove={(to) => moveTo(optionsAt, to)}
        onEdit={() => { const { name } = options; closeOptions(); onEdit(name); }}
        onDelete={() => {
          const { name } = options;
          closeOptions();
          deleteAt(name, optionsAt);
        }}
        onUseAsShot={() => restoreAsShot(options.name)}
      />
    </Section>
  );
}

/* The listing's video.

   eBay takes ONE video per listing (MAX_VIDEOS), MP4, up to 150MB and about
   a minute, and this card is the whole of the feature: pick the file, it goes
   up, eBay reviews it. There is no trimming, no thumbnail picking and no
   re-encode — eBay makes its own renditions from whatever it is given, so an
   editing pass here would cost the seller quality and buy nothing.

   The part that needs saying on screen is the WAIT. A video is not a photo:
   photos are fetched by eBay at publish time and appear at once, while a
   video goes into eBay's moderation queue and shows up on the listing within
   48 hours. A seller who publishes, looks at their listing and sees no video
   has done nothing wrong, and this card is the only place that can tell them
   so before they start again. */
function videoSize(bytes) {
  if (!bytes) return "";
  return bytes >= 1e6 ? `${(bytes / 1e6).toFixed(0)} MB`
    : `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

// The tile: a dashed "Add video" at the end of the photo grid until there
// is one, then the video itself in the same square. eBay allows one video
// (MAX_VIDEOS), so with a video there the tile offers no picker at all --
// nothing to click is the clearest way to say "one".
function VideoTile({ w }) {
  const { toast } = useToast();
  const [fileDrag, setFileDrag] = useState(false);
  const dragDepth = useRef(0);
  const videos = w.videos || [];
  const full = videos.length >= MAX_VIDEOS;

  // One way in for the picker and the drop, so what counts as a video cannot
  // differ between them — the mistake PhotosCard above documents having made.
  const addVideo = (files) => {
    const usable = files.filter(isVideoFile);
    if (!usable.length) {
      if (files.length) {
        toast("eBay only takes MP4 video. Export it as .mp4 (H.264) and try "
          + "again.", { kind: "warning" });
      }
      return;
    }
    if (full) {
      toast(`eBay allows ${MAX_VIDEOS} video per listing — remove the one `
        + "that's there to add a different one.", { kind: "warning" });
      return;
    }
    if (usable.length > 1) {
      toast(`eBay allows ${MAX_VIDEOS} video per listing, so only the first `
        + "was added.", { kind: "warning" });
    }
    w.addVideo(usable[0]);
  };

  const onDragEnter = (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    // Stops the photo grid's own drop state lighting up underneath.
    e.stopPropagation();
    dragDepth.current += 1;
    setFileDrag(true);
  };
  const onDragLeave = (e) => {
    e.stopPropagation();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (!dragDepth.current) setFileDrag(false);
  };
  const onDrop = (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepth.current = 0;
    setFileDrag(false);
    if (w.addingVideo) return;
    addVideo(Array.from(e.dataTransfer.files || []));
  };

  if (videos.length) {
    const v = videos[0];
    return (
      <div
        data-video-tile
        className="relative rounded-tile overflow-hidden bg-bg-sunken aspect-square grid place-items-center"
      >
        {v.url ? (
          // Plain <video controls>: the browser's own player, the seller's
          // own file. Nothing here uploads on play, and nothing re-encodes.
          <video
            src={v.url} controls preload="metadata"
            className="size-full object-contain bg-black/80"
          />
        ) : (
          // A video already on the eBay listing whose bytes this app never
          // held (an imported listing). There is nothing to play — eBay
          // hosts it — and pretending otherwise is a dead player.
          <span className="px-3 text-center text-12 text-ink-faint">
            <VideoIcon size={20} className="mx-auto mb-1" aria-hidden />
            This listing’s video is hosted by eBay
          </span>
        )}
        <span className="absolute top-1.5 left-1.5 rounded-full bg-black/55 text-white text-11 font-bold px-1.5 py-0.5 pointer-events-none">
          Video
        </span>
      </div>
    );
  }

  return (
    <label
      data-video-tile
      onDragEnter={onDragEnter}
      onDragOver={(e) => { if (hasFiles(e)) { e.preventDefault(); e.stopPropagation(); } }}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      title={`Optional. eBay allows ${MAX_VIDEOS} video per listing — MP4, up to a minute, 150MB. eBay reviews it, so it appears on the listing within 48 hours rather than straight away.`}
      className={cn(
        "relative rounded-tile border-2 border-dashed border-line bg-bg-sunken/40 aspect-square",
        "grid place-items-center cursor-pointer text-ink-secondary transition-colors duration-150",
        "hover:border-blue/50 hover:text-blue-ink",
        fileDrag && "border-blue text-blue-ink bg-blue-soft",
        w.addingVideo && "pointer-events-none opacity-70",
      )}
    >
      <input
        type="file" accept={VIDEO_ACCEPT} className="sr-only"
        disabled={w.addingVideo}
        onChange={(e) => {
          // Copied before the input is cleared: `value = ""` empties this
          // very FileList.
          addVideo(Array.from(e.target.files || []));
          e.target.value = "";
        }}
      />
      <span className="flex flex-col items-center gap-1 text-12 font-semibold">
        {w.addingVideo
          ? <Loader2 size={20} className="animate-spin" aria-hidden />
          : <VideoIcon size={20} aria-hidden />}
        {w.addingVideo ? "Uploading…" : fileDrag ? "Drop to add" : "Add video"}
      </span>
    </label>
  );
}

// Under the grid, only while there is a video: what eBay is doing with it
// (the 48-hour review, or its refusal in its own words), the size, and
// Remove. Remove is disabled when the app never held the file -- an eBay-
// hosted video on an imported listing is eBay's to remove.
function VideoCaption({ w, onRemove }) {
  const videos = w.videos || [];
  if (!videos.length) return null;
  return (
    <div className="mt-3 flex flex-col gap-2" data-video-caption>
      {videos.map((v) => (
        <div key={v.file || v.status}
          className="flex flex-wrap items-start gap-x-3 gap-y-1 text-13">
          <VideoIcon size={15} className="text-ink-faint shrink-0 mt-0.5" aria-hidden />
          <span className="flex-1 min-w-0">
            <span className="text-ink">{v.note}</span>
            {/* eBay's own words when it refused one — the seller has no
                other way to learn why, because the refusal lands days
                after they stopped looking. */}
            {v.message && (
              <span className="block mt-0.5 text-13 text-ink-secondary">{v.message}</span>
            )}
            {v.size ? (
              <span className="block text-12 text-ink-faint">{videoSize(v.size)}</span>
            ) : null}
          </span>
          <Button
            variant="ghost" size="sm"
            onClick={() => onRemove?.(v.file)}
            disabled={!v.file}
          >
            <X size={15} aria-hidden /> Remove video
          </Button>
        </div>
      ))}
    </div>
  );
}
