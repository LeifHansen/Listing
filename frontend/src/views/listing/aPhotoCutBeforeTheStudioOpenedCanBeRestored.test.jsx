/**
 * Restore item can bring back what a cutout took, even when the photo was
 * cut before the studio opened -- by the queue at upload, say.
 *
 * The studio built its layers from the working copy alone, so for a photo
 * that arrived already cut the "original" underneath WAS the cutout:
 * painting with Restore item brought back nothing. The server keeps the
 * photo as shot beside a cut photo; the studio now puts it underneath.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  button, click, mountStudio, settle, studio as dialog, stubPhone, stubWorld, until,
} from "./studio/studioHarness";

vi.mock("@/store", () => ({
  useApp: () => ({ bgRemoval: { available: false }, loadBgRemovalStatus() {}, openSettings() {} }),
}));
vi.mock("@/lib/bgRemoval/useLocalCutout", () => ({ useLocalCutout: () => ({ usable: false }) }));
const pairs = vi.hoisted(() => []);
vi.mock("./editorLayers", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, layersFromPair: (...args) => { pairs.push(args); return real.layersFromPair(...args); } };
});

function photoResponse(sha) {
  return Promise.resolve({
    ok: true, status: 200,
    headers: { get: (h) => (h.toLowerCase() === "x-source-sha256" ? sha : "") },
    blob: () => Promise.resolve(new Blob([sha], { type: "image/jpeg" })),
  });
}

let studio;
function world(shotSha) {
  stubWorld((url) => {
    if (!url.includes("/api/image/file/")) return null;
    return photoResponse(url.includes("which=source") ? shotSha : "working-sha");
  });
  // jsdom has no object URLs; the photo "loads" from any URL.
  URL.createObjectURL = () => "blob:photo";
  URL.revokeObjectURL = () => {};
}

beforeEach(() => { pairs.length = 0; studio = mountStudio(); });
afterEach(async () => {
  await studio.unmount();
  delete URL.createObjectURL;
  delete URL.revokeObjectURL;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const hint = () => dialog().querySelector("p.text-xs").textContent;

describe("a photo cut before the studio opened", () => {
  it("opens over the photo as shot, so Restore item has something to bring back", async () => {
    world("as-shot-sha");
    await studio.render({ name: "img_000.jpg" });
    // Two photos to fetch and decode.
    await until(() => pairs.length > 0);
    expect(pairs).toHaveLength(1);
    await click("Restore item");
    expect(hint()).toContain("bring it back");
  });

  it("can be compared on a phone with the photo as shot before anything is changed", async () => {
    stubPhone();
    world("as-shot-sha");
    await studio.render({ name: "img_000.jpg" });
    await until(() => pairs.length > 0);
    await settle(20);
    const compare = () => button("Compare with the photo before retouching");
    expect(compare().disabled).toBe(false);
    await click("Compare with the photo before retouching");
    expect(compare().getAttribute("aria-pressed")).toBe("true");
  });
});

describe("a photo that was never cut", () => {
  it("has nothing underneath to restore, and Restore item says so", async () => {
    world("working-sha");      // the server sends the working copy as the source
    await studio.render({ name: "img_000.jpg" });
    await settle(50);
    expect(pairs).toHaveLength(0);
    await click("Restore item");
    expect(hint()).toContain("nothing to bring back");
    expect(button("Restore item").getAttribute("aria-pressed")).toBe("true");
  });

  it("has nothing to compare on a phone until something is changed", async () => {
    stubPhone();
    world("working-sha");
    await studio.render({ name: "img_000.jpg" });
    await settle(50);
    expect(button("Compare with the photo before retouching").disabled).toBe(true);
  });
});
