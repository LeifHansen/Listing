/**
 * The browser-side downscale: what it must never do to a photo.
 *
 * It must not turn a transparent photo black. A canvas starts fully
 * transparent and toBlob("image/jpeg") composites what it cannot store onto
 * SOLID BLACK — that is what the HTML spec requires. So every uploaded photo
 * carrying an alpha channel (a PNG cut-out, an iPhone "lift subject" shot,
 * anything another photo tool exported) reached the server already black
 * behind the item: services/images._flatten exists to composite alpha onto
 * the pipeline's canvas colour, and there was no alpha left for it to
 * composite by the time the file arrived.
 *
 * And it must not send a phone photo lying on its side. A canvas keeps
 * pixels, not the camera's Orientation tag, so the only turn the server
 * ever sees is the one the browser applied when it decoded the photo — and
 * browsers have not agreed on whether to apply it. Reported as a batch of
 * cutouts where every item lay sideways. So the uploader asks the browser
 * what it does, with a two-pixel probe, and when the answer is "nothing" it
 * reads the tag off the JPEG itself and turns the photo by hand; when there
 * is no answer at all, the photo goes exactly as it is and the server, which
 * reads the tag, turns it. See lib/photoOrientation.
 *
 * And preparing a pile must not take the app down with it. A decoded photo
 * is width x height x 4 bytes — 192 MB at 48MP — and four at once on an
 * older phone is enough for the OS to kill the webview, pile and all. So
 * the pile is prepared as many at a time as the device's memory and cores
 * allow, costed from each photo's own header, with every decode and canvas
 * handed back as soon as it is done, and the caller told how far it got.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  decodeBudget, downscaleAllForUpload, downscaleForUpload, headerPixels,
} from "./api";

const CANVAS_COLOR = "#ffffff";  // services/images.WHITE, what _flatten composites onto

function bigPhoto(type = "image/png") {
  // Over MAX_UPLOAD_SIDE, so the re-encode path runs rather than the
  // pass-through for photos small enough to send as they are.
  return new File([new Uint8Array(64)], "cutout.png", { type });
}

// A phone JPEG tagged Orientation 6: the sensor lay on its side, so the
// stored frame is landscape and the photo is portrait. Just the head — the
// decode is stubbed, and the tag reader stops at the image data.
function phoneJpeg() {
  const exif = [
    0x45, 0x78, 0x69, 0x66, 0, 0,             // "Exif\0\0"
    0x4d, 0x4d, 0, 42, 0, 0, 0, 8,            // TIFF, big-endian, IFD0 at 8
    0, 1,                                     // one entry:
    0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, // Orientation, SHORT, 1, = 6
    0, 0, 0, 0,
  ];
  const bytes = [0xff, 0xd8, 0xff, 0xe1, 0, exif.length + 2, ...exif,
                 0xff, 0xda, 0, 2];
  return new File([new Uint8Array(bytes)], "IMG_0001.jpg", { type: "image/jpeg" });
}

// The decoder, stubbed. The probe is a bare Blob and answers as a browser
// that applies the tag (1x2) or one that does not (2x1); a photo is a File,
// and decodes at the size it is STORED at.
function stubDecoder({ appliesTag = true, width = 3000, height = 3000 } = {}) {
  const probe = appliesTag ? { width: 1, height: 2 } : { width: 2, height: 1 };
  vi.stubGlobal("createImageBitmap", vi.fn(async (blob) => (
    blob instanceof File ? { width, height, close() {} } : { ...probe, close() {} }
  )));
}

function stubCanvas() {
  const seen = {};
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(
    function toBlob(cb) {
      seen.canvas = this;
      // The size that was encoded. Read here because the canvas is handed
      // back (sized to nothing) as soon as the JPEG is out.
      seen.size = [this.width, this.height];
      cb(new Blob([new Uint8Array(8)], { type: "image/jpeg" }));
    });
  return seen;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("downscaleForUpload", () => {
  it("paints an opaque backdrop before drawing the photo", async () => {
    stubDecoder();
    const seen = stubCanvas();

    const out = await downscaleForUpload(bigPhoto());

    expect(out.type).toBe("image/jpeg");
    const calls = seen.canvas.getContext("2d").calls;
    const fill = calls.findIndex((c) => c.op === "fillRect");
    const draw = calls.findIndex((c) => c.op === "drawImage");
    expect(fill).toBeGreaterThanOrEqual(0);
    expect(fill).toBeLessThan(draw);
    // The whole frame, in the colour the server would have composited onto —
    // so a photo that is downscaled here and one small enough to skip this
    // land on the same backdrop instead of one of them landing on black.
    expect(calls[fill].args).toEqual([0, 0, 2000, 2000]);
    expect(calls[fill].fillStyle).toBe(CANVAS_COLOR);
    // A browser that applies the tag decodes an upright photo: no turn.
    expect(calls.some((c) => c.op === "transform")).toBe(false);
  });

  it("turns a phone photo by hand when the browser leaves the camera's tag alone", async () => {
    stubDecoder({ appliesTag: false, width: 4000, height: 3000 });
    const seen = stubCanvas();

    const out = await downscaleForUpload(phoneJpeg());

    expect(out.type).toBe("image/jpeg");
    // The canvas is the photo's UPRIGHT size — portrait, halved to fit —
    // and the stored landscape frame is drawn onto it under a quarter turn
    // clockwise, which is what Orientation 6 means.
    expect(seen.size).toEqual([1500, 2000]);
    const calls = seen.canvas.getContext("2d").calls;
    const turn = calls.find((c) => c.op === "transform");
    expect(turn.args).toEqual([0, 1, -1, 0, 1500, 0]);
    const draw = calls.find((c) => c.op === "drawImage");
    expect(draw.args.slice(1)).toEqual([0, 0, 2000, 1500]);
    // The backdrop still goes down first, over the whole upright frame.
    const fill = calls.find((c) => c.op === "fillRect");
    expect(fill.args).toEqual([0, 0, 1500, 2000]);
  });

  it("sends a photo as it is when the tag is left alone and there is no JPEG to read it from", async () => {
    // A PNG carries no tag this reads, so there is nothing to turn by hand;
    // the file goes untouched rather than re-encoded on a guess.
    stubDecoder({ appliesTag: false });
    stubCanvas();
    const file = bigPhoto();

    await expect(downscaleForUpload(file)).resolves.toBe(file);
  });

  it("sends a photo as it is when the browser's decode cannot be probed", async () => {
    // A probe that decodes to neither answer says nothing about the browser.
    // The one safe move is to send the photo with its tag on: the server
    // reads it, and turns the photo itself.
    stubDecoder({ appliesTag: true, width: 3000, height: 3000 });
    globalThis.createImageBitmap.mockImplementation(async () => (
      { width: 3000, height: 3000, close() {} }));
    stubCanvas();
    const file = bigPhoto();

    await expect(downscaleForUpload(file)).resolves.toBe(file);
  });

  it("still uploads the original when the photo can't be decoded", async () => {
    // Neither decode path works — the guarantee is that the upload goes ahead
    // with the file as it arrived rather than failing on an optimization.
    vi.stubGlobal("createImageBitmap", vi.fn(async () => {
      throw new Error("no options bag");
    }));
    vi.stubGlobal("URL", { createObjectURL: () => "blob:x", revokeObjectURL() {} });
    vi.stubGlobal("Image", class FailingImage {
      set src(_value) { setTimeout(() => this.onerror?.(new Error("decode")), 0); }
    });
    const file = bigPhoto();

    await expect(downscaleForUpload(file)).resolves.toBe(file);
  });
});

describe("what a prepared photo leaves behind", () => {
  it("hands back the canvas and the decode once the photo is encoded", async () => {
    const close = vi.fn();
    vi.stubGlobal("createImageBitmap", vi.fn(async (blob) => (
      blob instanceof File ? { width: 3000, height: 3000, close } : { width: 1, height: 2, close() {} }
    )));
    const seen = stubCanvas();

    await downscaleForUpload(bigPhoto());

    expect(close).toHaveBeenCalledTimes(1);
    expect([seen.canvas.width, seen.canvas.height]).toEqual([0, 0]);
  });

  it("lets go of the decode even when drawing it fails", async () => {
    const close = vi.fn();
    vi.stubGlobal("createImageBitmap", vi.fn(async (blob) => (
      blob instanceof File ? { width: 3000, height: 3000, close } : { width: 1, height: 2, close() {} }
    )));
    const Context = document.createElement("canvas").getContext("2d").constructor;
    vi.spyOn(Context.prototype, "drawImage").mockImplementation(() => {
      throw new Error("out of memory");
    });
    const file = bigPhoto();

    await expect(downscaleForUpload(file)).resolves.toBe(file);
    expect(close).toHaveBeenCalledTimes(1);
  });
});

// A JPEG head that says how big the photo is: the JFIF header, then the
// frame header with the height and width. Nothing after it is read.
function jpegOf(width, height, name = "IMG.jpg") {
  const bytes = [
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 1, 1, 0, 0, 1, 0, 1, 0, 0,
    0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255,
    3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1,
    0xff, 0xda, 0, 2,
  ];
  return new File([new Uint8Array(bytes)], name, { type: "image/jpeg" });
}

describe("preparing a pile", () => {
  let active;
  let most;

  // A decode that takes a moment and is counted from start to close, so
  // how many photos were held at once can be read afterwards.
  function slowDecoder(width, height) {
    active = 0;
    most = 0;
    vi.stubGlobal("createImageBitmap", vi.fn(async (blob) => {
      if (!(blob instanceof File)) return { width: 1, height: 2, close() {} };
      active += 1;
      most = Math.max(most, active);
      await new Promise((r) => setTimeout(r, 20));
      return { width, height, close: () => { active -= 1; } };
    }));
  }

  function device({ memoryGb, cores }) {
    Object.defineProperty(navigator, "deviceMemory", { configurable: true, get: () => memoryGb });
    Object.defineProperty(navigator, "hardwareConcurrency", { configurable: true, get: () => cores });
  }

  afterEach(() => {
    delete navigator.deviceMemory;
    delete navigator.hardwareConcurrency;
  });

  it("tells the caller how far it has got, and keeps the pile's order", async () => {
    device({ memoryGb: 8, cores: 8 });
    slowDecoder(4000, 3000);
    stubCanvas();
    const files = ["a.jpg", "b.jpg", "c.jpg"].map((n) => jpegOf(4000, 3000, n));
    const seen = [];

    const out = await downscaleAllForUpload(files, { onProgress: (p) => seen.push(p) });

    expect(seen).toEqual([0, 1, 2, 3].map((done) => ({ done, total: 3 })));
    expect(out.map((f) => f.name)).toEqual(["a.jpg", "b.jpg", "c.jpg"]);
  });

  it("works on one large photo at a time on a phone with little memory", async () => {
    device({ memoryGb: 2, cores: 8 });
    slowDecoder(8000, 6000);
    stubCanvas();

    await downscaleAllForUpload([1, 2, 3].map(() => jpegOf(8000, 6000)));

    expect(most).toBe(1);
  });

  it("works on several ordinary photos at once where there is room", async () => {
    device({ memoryGb: 8, cores: 8 });
    slowDecoder(4000, 3000);
    stubCanvas();

    await downscaleAllForUpload([1, 2, 3, 4, 5, 6].map(() => jpegOf(4000, 3000)));

    expect(most).toBe(4);
  });

  it("never runs more at once than there are cores to spare", async () => {
    device({ memoryGb: 8, cores: 2 });
    slowDecoder(4000, 3000);
    stubCanvas();

    await downscaleAllForUpload([1, 2, 3].map(() => jpegOf(4000, 3000)));

    expect(most).toBe(1);
  });

  it("still takes a limit in place of the options", async () => {
    device({ memoryGb: 8, cores: 8 });
    slowDecoder(4000, 3000);
    stubCanvas();

    await downscaleAllForUpload([1, 2, 3, 4].map(() => jpegOf(4000, 3000)), 2);

    expect(most).toBe(2);
  });

  it("stops starting photos when the caller cancels", async () => {
    device({ memoryGb: 2, cores: 8 });
    slowDecoder(8000, 6000);
    stubCanvas();
    const ctl = new AbortController();
    const files = [1, 2, 3, 4].map(() => jpegOf(8000, 6000));

    const err = await downscaleAllForUpload(files, {
      signal: ctl.signal,
      onProgress: ({ done }) => { if (done === 1) ctl.abort(); },
    }).catch((e) => e);

    expect(err.kind).toBe("aborted");
    const decoded = createImageBitmap.mock.calls.filter(([b]) => b instanceof File);
    expect(decoded.length).toBeLessThan(files.length);
  });

  it("says nothing more about a pile once the caller has cancelled it", async () => {
    // A photo already in hand when the cancel comes still finishes. Its
    // "done" must not reach a caller that has moved on: the next pile's
    // "Preparing 1 of 10" would be overwritten by this one's 2 of 4.
    device({ memoryGb: 8, cores: 8 });
    slowDecoder(4000, 3000);
    stubCanvas();
    const ctl = new AbortController();
    const heard = [];
    const files = [1, 2, 3, 4].map(() => jpegOf(4000, 3000));

    const err = await downscaleAllForUpload(files, {
      limit: 2,
      signal: ctl.signal,
      onProgress: ({ done }) => {
        heard.push(done);
        if (done === 1) ctl.abort();
      },
    }).catch((e) => e);
    const byTheCancel = [...heard];
    await new Promise((r) => setTimeout(r, 60));

    expect(err.kind).toBe("aborted");
    expect(byTheCancel).toEqual([0, 1]);
    expect(heard).toEqual(byTheCancel);
  });
});

describe("how big a photo is, from its first bytes", () => {
  const head = (bytes) => new Uint8Array(bytes).buffer;

  it("reads a JPEG's frame header past the segments before it", async () => {
    const buffer = await jpegOf(8000, 6000).arrayBuffer();
    expect(headerPixels(buffer)).toBe(48000000);
  });

  it("reads PNG, GIF and the three kinds of WebP", () => {
    const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13,
                 0x49, 0x48, 0x44, 0x52, 0, 0, 0x0f, 0xa0, 0, 0, 0x0b, 0xb8];
    expect(headerPixels(head(png))).toBe(4000 * 3000);

    const gif = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xf0, 0x00];
    expect(headerPixels(head(gif))).toBe(320 * 240);

    const riff = (chunk, data) => [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
                                   ...chunk, 0, 0, 0, 0, ...data];
    const vp8 = riff([0x56, 0x50, 0x38, 0x20],
                     [0, 0, 0, 0x9d, 0x01, 0x2a, 0xa0, 0x0f, 0xb8, 0x0b]);
    expect(headerPixels(head(vp8))).toBe(4000 * 3000);
    // Lossless: 14 bits of width-1, then 14 of height-1, after the 0x2f.
    const bits = (3999 | (2999 << 14)) >>> 0;
    const vp8l = riff([0x56, 0x50, 0x38, 0x4c],
                      [0x2f, bits & 255, (bits >> 8) & 255, (bits >> 16) & 255, bits >>> 24]);
    expect(headerPixels(head(vp8l))).toBe(4000 * 3000);
    const vp8x = riff([0x56, 0x50, 0x38, 0x58],
                      [0, 0, 0, 0, 0x9f, 0x0f, 0x00, 0xb7, 0x0b, 0x00]);
    expect(headerPixels(head(vp8x))).toBe(4000 * 3000);
  });

  it("takes the whole image, not one tile, from a HEIC", () => {
    const ispe = (w, h) => [0, 0, 0, 20, 0x69, 0x73, 0x70, 0x65, 0, 0, 0, 0,
                            w >>> 24, (w >> 16) & 255, (w >> 8) & 255, w & 255,
                            h >>> 24, (h >> 16) & 255, (h >> 8) & 255, h & 255];
    const heic = [0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63,
                  ...ispe(512, 512), ...ispe(4032, 3024), ...ispe(512, 512)];
    expect(headerPixels(head(heic))).toBe(4032 * 3024);
  });

  it("says nothing about bytes it does not recognise", () => {
    expect(headerPixels(head([1, 2, 3, 4, 5, 6, 7, 8]))).toBeNull();
    expect(headerPixels(head([]))).toBeNull();
  });
});

describe("how much a device is given to hold at once", () => {
  afterEach(() => { delete window.matchMedia; });

  it("follows the memory the browser reports, within bounds", () => {
    const MB = 1024 * 1024;
    expect(decodeBudget({ deviceMemory: 4, hardwareConcurrency: 8 }).bytes).toBe(256 * MB);
    expect(decodeBudget({ deviceMemory: 0.5, hardwareConcurrency: 8 }).bytes).toBe(128 * MB);
    expect(decodeBudget({ deviceMemory: 8, hardwareConcurrency: 8 }).bytes).toBe(512 * MB);
  });

  it("is cautious on a phone that does not say, and generous on a desktop", () => {
    const MB = 1024 * 1024;
    window.matchMedia = () => ({ matches: true });
    expect(decodeBudget({ hardwareConcurrency: 6 }).bytes).toBe(256 * MB);
    window.matchMedia = () => ({ matches: false });
    expect(decodeBudget({ hardwareConcurrency: 6 }).bytes).toBe(768 * MB);
  });

  it("keeps a core free and never works on more than four", () => {
    expect(decodeBudget({ hardwareConcurrency: 1 }).slots).toBe(1);
    expect(decodeBudget({ hardwareConcurrency: 4 }).slots).toBe(3);
    expect(decodeBudget({ hardwareConcurrency: 16 }).slots).toBe(4);
    expect(decodeBudget({}).slots).toBe(2);
  });
});
