/**
 * The studio's transparent PNG arrives from the server as a `data:` URL and
 * has to become a real file before it can leave the app: a download on the
 * web, the share sheet inside the iPhone and Android apps (where a download
 * link does nothing). fetch() cannot read a data: URL under the app's content
 * policy, so the bytes are decoded by hand -- and a decoder that is one byte
 * or one type off hands the seller a file nothing will open.
 */
import { describe, expect, it } from "vitest";

import { blobFromDataUrl } from "./photoFile.js";

async function bytesOf(blob) {
  return Array.from(new Uint8Array(await blob.arrayBuffer()));
}

describe("a data: URL becomes the file it holds", () => {
  it("keeps every byte, including the ones that are not text", async () => {
    const raw = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x80];
    const url = `data:image/png;base64,${btoa(String.fromCharCode(...raw))}`;
    const blob = blobFromDataUrl(url);
    expect(blob.type).toBe("image/png");
    expect(await bytesOf(blob)).toEqual(raw);
  });

  it("reads a URL that is not base64 as the text it is", async () => {
    const blob = blobFromDataUrl("data:text/plain,a%20b");
    expect(blob.type).toBe("text/plain");
    expect(await blob.text()).toBe("a b");
  });

  it("refuses anything that is not a data: URL rather than guess", () => {
    expect(() => blobFromDataUrl("https://example.com/a.png")).toThrow();
    expect(() => blobFromDataUrl("")).toThrow();
    expect(() => blobFromDataUrl(null)).toThrow();
  });
});
