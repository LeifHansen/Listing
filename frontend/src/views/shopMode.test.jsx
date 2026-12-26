/* Shop Mode, from the side of someone standing in a shop.
 *
 * This is the screen where being wrong costs cash rather than a re-edit: the
 * seller reads an answer here and then pays for the item, on one bar of
 * signal, with one hand. What these tests hold down:
 *
 * The answer says what kind of answer it is. Sold prices and asking prices
 * are different evidence, and the screen used to tell them apart with a
 * parenthesis at the end of a 12px line under a confident "≈ $24.99". A
 * price that could not be looked up is not a market with nothing in it
 * (lib/priceLookup), and the screen routes that difference through.
 *
 * The answer is brought to the seller: when a scan lands, focus moves to its
 * name, and while it runs the status says the real stage, in a live region.
 *
 * A failure keeps the photo. A dropped upload used to end in a toast with a
 * publish's "check before trying again" advice and "Nothing scanned yet",
 * the photo gone. Now the photo stays with a Try again that resumes where it
 * stopped, a lost identify answer is looked for on the server before the
 * charged call runs again, offline sends nothing, and an unconfigured server
 * never shows its environment variables to a seller.
 *
 * The scan survives: leaving the screen and coming back, scanning the next
 * item, a reload; and it belongs to the account that made it.
 *
 * Saving does what it says. "Save to Finds" keeps the seller in the aisle
 * with a toast whose View waits for the reload (the Finds tab is hidden
 * while its count is zero, so an early jump landed on a tab that was not
 * there); "Start a listing" opens the editor on the scan's own record with
 * no second upload; a failed save says one sentence, the server's own.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { ShopMode } from "@/views/ShopMode";
import { AuthDialog } from "@/components/AuthDialog";
import { reportDevice } from "@/lib/connectivity";
import { MODEL_TIMEOUT_MS } from "@/lib/api";
import { TRIP_PREFIX, resetScanSessionForTests } from "@/lib/scanSession";

// The shelf scan reads frames out of a recorded video, and jsdom decodes no
// video at all — <video> fires neither onloadedmetadata nor onerror, so the
// real extractFrames would wait forever. Everything else in lib/api stays
// real (the upload, the price call, the error sentences are the subject
// here); only the decode is replaced, and it records what it was asked for.
const frameCalls = [];
let frameCount = null;
vi.mock("@/lib/api", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    extractFrames: vi.fn(async (file, maxFrames = 6) => {
      frameCalls.push(maxFrames);
      // A video the webview cannot decode: the real extractFrames waits on
      // an onloadedmetadata that never fires, and so does this.
      if (frameCount === "never") return new Promise(() => {});
      return Array.from({ length: frameCount ?? maxFrames },
                        () => new Blob([new Uint8Array([1])], { type: "image/jpeg" }));
    }),
  };
});

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const LISTING = {
  title: "Pyrex Spring Blossom bowl", brand: "Pyrex", condition: "used_good",
  category_id: "870", images: ["img_000.jpg"], description: "A bowl.",
};

const SOLD_SOURCE = {
  source: "sold_comps", label: "What comparable items actually sold for",
  sold_data: true, estimate: 42, low: 30, high: 55, count: 12,
  sample: [{ title: "Pyrex Spring Blossom 403", price: 38, condition: "Used",
             url: "https://www.ebay.com/itm/1" }],
  search_url: "https://www.ebay.com/sch/i.html?_nkw=pyrex&LH_Sold=1&LH_Complete=1",
};

const ASKING_SOURCE = {
  source: "active_comps", label: "Live asking prices on eBay", sold_data: false,
  estimate: 30, low: 15, high: 50, count: 20, sample: [],
  search_url: "https://www.ebay.com/sch/i.html?_nkw=pyrex&LH_BIN=1",
};

const answerFor = (src, price = 42) => ({
  checked: true, gtin: "", sources: [src],
  suggestion: { price, low: src.low, high: src.high, count: src.count,
                basis: src.label, sold_data: src.sold_data },
});

const BASE = {
  "/api/auth/me": { user: { id: 7, email: "seller@example.com" } },
  "/api/health": { anthropic_configured: true, ebay_configured: true,
                   taxonomy_configured: true },
  "/api/ebay/status": { connected: true },
  "/api/notifications": { notifications: [], unread: 0, checked: true },
  "/api/marketplaces": { marketplaces: [] },
  "/api/tokens": { enabled: false, total: 0, packs: [], costs: {} },
};

function json(body, status = 200) {
  return Promise.resolve({
    ok: status < 400, status,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

const dropped = () => Promise.reject(new TypeError("Failed to fetch"));
// An answer that never comes: the fetch ends only when the request's own
// signal is aborted, as a real one does.
const hangsUntilAborted = (calls, init = {}) => new Promise((_, reject) => {
  init.signal?.addEventListener?.("abort", () => reject(
    Object.assign(new Error("The operation was aborted."), { name: "AbortError" })));
});

/* A server for a trip.
 *
 * `price`        "sold" | "asking" | "none" | "unreachable" (or a function).
 * `upload`       a function answering /api/upload (default: sess42).
 * `identify`     a function answering /api/identify (default: LISTING).
 * `row`          whether GET /api/listings/sess42 finds the scanned record
 *                (true once identify has answered, unless told otherwise).
 * `hold`         { identify, price, listings }: promises those answers wait on.
 * `signedOut`, `tokens`, `health`, `addFails`: as named.
 */
function server(calls, opts = {}) {
  const {
    price = "sold", addFails = false, signedOut = false, tokens = false,
    health = BASE["/api/health"], hold = {},
  } = opts;
  let listingReads = 0;
  let identified = opts.row === true;
  let user = signedOut ? null : BASE["/api/auth/me"].user;
  return async (url, init = {}) => {
    const path = String(url);
    const body = () => { try { return JSON.parse(init.body || "{}"); } catch { return null; } };
    if (path.startsWith("/api/auth/me")) return json({ user });
    if (path.startsWith("/api/auth/login")) {
      calls.push({ path: "/api/auth/login" });
      user = BASE["/api/auth/me"].user;
      return json({ user, token: "t" });
    }
    if (path.startsWith("/api/health")) return json(health);
    if (path.startsWith("/api/tokens")) {
      return json({ ...BASE["/api/tokens"], enabled: tokens });
    }
    if (path.startsWith("/api/upload")) {
      calls.push({ path: "/api/upload" });
      if (opts.upload) return opts.upload(calls);
      return json({ session_id: "sess42" });
    }
    if (path.startsWith("/api/identify/")) {
      calls.push({ path: "/api/identify" });
      if (hold.identify) await hold.identify;
      if (opts.identify) return opts.identify(calls, init);
      identified = true;
      return json({ listing: { ...LISTING }, confidence: "high" });
    }
    if (path.startsWith("/api/price-suggestions")) {
      calls.push({ path: "/api/price-suggestions", body: body() });
      if (hold.price) await hold.price;
      if (typeof price === "function") return price(calls);
      // Never reached eBay: the request itself fails, which is what lib/api
      // turns into the `checked: false` the view has to tell apart from an
      // empty market.
      if (price === "unreachable") return json({ detail: "eBay is busy." }, 503);
      // Looked, and the market has nothing like it.
      if (price === "none") return json({ suggestion: null, checked: true, sources: [] });
      if (price === "asking") return json(answerFor(ASKING_SOURCE, 29.99));
      return json(answerFor(SOLD_SOURCE));
    }
    if (path.startsWith("/api/shelf-scan")) {
      // How many frames actually went out, which is the half of the frame
      // count that a maxFrames argument alone would not prove.
      const sent = init.body?.getAll ? init.body.getAll("files").length : 0;
      calls.push({ path: "/api/shelf-scan", frames: sent });
      return json({ items: [{ name: "a brass lamp", confidence: "medium",
                              reason: "signed base", location: "top shelf" }] });
    }
    if (path.startsWith("/api/inventory/add")) {
      calls.push({ path: "/api/inventory/add", body: body() });
      if (addFails) {
        return json({ detail: "Couldn't save that to your inventory just "
                              + "now. Try again in a moment." }, 503);
      }
      return json({ ok: true, id: "sess42" });
    }
    const one = path.match(/^\/api\/listings\/([^/?]+)$/);
    if (one) {
      calls.push({ path: `/api/listings/${one[1]}` });
      if (one[1] === "sess42" && (opts.row ?? identified)) {
        return json({ id: "sess42", status: "unlisted",
                      listing: { ...LISTING, ai_confidence: "high" } });
      }
      return json({ detail: "Listing not found." }, 404);
    }
    if (path.startsWith("/api/listings")) {
      calls.push({ path: "/api/listings" });
      const answer = json({ authed: true, db: { configured: true, connected: true },
                            listings: [] });
      // The first read is the boot one; only a later reload is held.
      if (hold.listings && ++listingReads > 1) return hold.listings.then(() => answer);
      return answer;
    }
    const key = Object.keys(BASE).find((k) => path.startsWith(k));
    return key ? json(BASE[key]) : json({ detail: "Not found" }, 404);
  };
}

/* Where the app would send the seller, and what it is showing. `view` and
 * `listingsTab` live in the store, and openListings("finds") sets both — so
 * a jump is only observable to a component that reads them. */
function Probe() {
  const { view, listingsTab } = useApp();
  return <div data-probe>{`view=${view} tab=${listingsTab}`}</div>;
}

let root;
let host;

async function flush(turns = 2) {
  for (let i = 0; i < turns; i++) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
}

function tree(screen = <ShopMode />) {
  return (
    <ToastProvider>
      <AppProvider>
        {screen}
        <AuthDialog />
        <Probe />
      </AppProvider>
    </ToastProvider>
  );
}

async function mount(calls = [], opts) {
  vi.stubGlobal("fetch", vi.fn(server(calls, opts)));
  host = document.createElement("div");
  // index.html's <div id="root">: the element an open dialog makes inert,
  // and so the one the scan bar has to live in for that to cover it.
  host.id = "root";
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(tree()); });
  await flush(3);
}

/** Another tab, and back: the screen unmounts and mounts again. */
async function leaveAndComeBack() {
  await act(async () => { root.render(tree(<div>Home</div>)); });
  await flush();
  expect(host.textContent).not.toContain("Pyrex Spring Blossom bowl");
  await act(async () => { root.render(tree()); });
  await flush();
}

// document.body, not the mount host: the toasts render through a portal on
// <body>, and what they say is half of what this screen owes.
const text = () => document.body.textContent || "";
const probe = () => host.querySelector("[data-probe]")?.textContent || "";
const status = () => host.querySelector('[role="status"][aria-live="polite"]')?.textContent || "";

function input(accept, { capture } = {}) {
  return [...host.querySelectorAll('input[type="file"]')]
    .find((i) => (i.getAttribute("accept") || "").startsWith(accept)
      && (capture === undefined || i.hasAttribute("capture") === capture));
}

/** Hand a file to one of the hidden pickers, the way the camera does. */
async function pick(accept, file, opts) {
  const el = input(accept, opts);
  expect(el).toBeTruthy();
  Object.defineProperty(el, "files", { value: [file], configurable: true });
  await act(async () => { el.dispatchEvent(new Event("change", { bubbles: true })); });
  await flush(4);
}

const photo = () =>
  new File([new Uint8Array([1, 2, 3])], "find.jpg", { type: "image/jpeg" });

const clip = () =>
  new File([new Uint8Array([1, 2, 3])], "shelf.mp4", { type: "video/mp4" });

function button(label) {
  return [...document.body.querySelectorAll("button")]
    .find((b) => (b.textContent || "").trim().includes(label));
}

async function press(label) {
  const b = button(label);
  expect(b, `a button saying "${label}"`).toBeTruthy();
  await act(async () => { b.click(); });
  await flush(4);
}

async function signInThroughTheDialog() {
  const typeInto = (el, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const email = document.body.querySelector('input[type="email"]');
  const password = document.body.querySelector('input[type="password"]');
  expect(email && password).toBeTruthy();
  await act(async () => {
    typeInto(email, "seller@example.com");
    typeInto(password, "correct horse");
  });
  await act(async () => {
    password.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await flush(6);
}

beforeEach(() => {
  localStorage.clear();
  resetScanSessionForTests({ storage: false });
  reportDevice(true);
  // lib/api gates every photo-bearing call on the stored AI consent; without
  // it the upload never reaches fetch (see lib/aiConsent).
  localStorage.setItem("thryft-ai-consent", "yes");
  frameCalls.length = 0;
  frameCount = null;
  let n = 0;
  URL.createObjectURL = vi.fn(() => `blob:preview-${n++}`);
  URL.revokeObjectURL = vi.fn();
  // jsdom has no image decoder, and its <img> fallback fires neither onload
  // nor onerror — so without this the pre-upload downscale waits forever.
  globalThis.createImageBitmap = vi.fn(async () => (
    { width: 10, height: 10, close() {} }));
  // Nor a JPEG encoder, for the trip's thumbnail.
  HTMLCanvasElement.prototype.toDataURL = vi.fn(() => "data:image/jpeg;base64,AAAA");
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  reportDevice(true);
});

describe("a scan in a shop", () => {
  it("says the price is what it sold for, how many sales, and over what period", async () => {
    const calls = [];
    await mount(calls);
    await pick("image/*", photo());

    expect(text()).toContain("Pyrex Spring Blossom bowl");
    expect(text()).toContain("Sold prices");
    expect(text()).toContain("Suggested list price");
    expect(text()).toContain("$42");
    expect(text()).toContain("Typically sold for $30–$55");
    expect(text()).toContain("12 sales in the last 90 days");
    expect(text()).toContain("Plenty of recent sales to go on.");
    // The comps were asked for with what the scan actually found, not a
    // bare title: brand and category are what make the answer sharp.
    const asked = calls.find((c) => c.path === "/api/price-suggestions");
    expect(asked.body.query).toContain("Pyrex");
    expect(asked.body.category_id).toBe("870");
  });

  it("labels asking prices as asking prices, not proof of value", async () => {
    await mount([], { price: "asking" });
    await pick("image/*", photo());

    expect(text()).toContain("Asking prices, not sold yet");
    expect(text()).toContain("Typically listed at $15–$50");
    expect(text()).toContain("20 listings for sale now");
    expect(text()).toContain("not proof of what it sells for");
    expect(text()).not.toContain("Sold prices");
    // No single number in large type from what other sellers hope to get.
    expect(text()).not.toContain("Suggested list price");
    expect(text()).not.toContain("$29.99");
  });

  it("does not report a failed lookup as a market with nothing in it, and can ask again",
     async () => {
       let lookups = 0;
       await mount([], { price: () => (++lookups === 1
         ? json({ detail: "eBay is busy." }, 503) : json(answerFor(SOLD_SOURCE))) });
       await pick("image/*", photo());

       // The item was still identified: the price is best-effort and never
       // takes the scan down with it.
       expect(text()).toContain("Pyrex Spring Blossom bowl");
       expect(text()).toContain("We couldn’t check eBay’s prices just now");
       expect(text()).not.toContain("Nothing comparable");

       await press("Check prices again");
       expect(text()).toContain("Typically sold for $30–$55");
     });

  it("says so when the market has nothing comparable, and still offers to save", async () => {
    await mount([], { price: "none" });
    await pick("image/*", photo());

    expect(text()).toContain("Nothing comparable is listed or has sold on eBay");
    expect(text()).not.toContain("We couldn’t check eBay’s prices");
    expect(button("Save to Finds")).toBeTruthy();
  });

  it("moves focus to the answer when a scan lands", async () => {
    await mount();
    await pick("image/*", photo());

    const heading = document.activeElement;
    expect(heading.tagName).toBe("H2");
    expect(heading.textContent).toBe("Pyrex Spring Blossom bowl");
  });

  it("shows the real stage while it works, in a live region, and the scan buttons wait",
     async () => {
       let identifyDone;
       let priceDone;
       const hold = {
         identify: new Promise((r) => { identifyDone = r; }),
         price: new Promise((r) => { priceDone = r; }),
       };
       await mount([], { hold });
       await pick("image/*", photo());

       expect(status()).toContain("Working out what it is…");
       expect(status()).toContain("Step 2 of 3");
       expect(host.querySelector('img[src="/brand/mobile/processing-identification.webp"]'))
         .toBeTruthy();
       // A second photo cannot be started over the first.
       expect(button("Scanning…").disabled).toBe(true);
       expect(button("Photo").disabled).toBe(true);

       await act(async () => { identifyDone(); });
       await flush(4);
       expect(status()).toContain("Checking eBay prices…");
       expect(host.querySelector('img[src="/brand/mobile/processing-price-research.webp"]'))
         .toBeTruthy();

       await act(async () => { priceDone(); });
       await flush(4);
       expect(text()).toContain("Typically sold for $30–$55");
       expect(button("Scan next").disabled).toBe(false);
     });

  it("explains itself in a sentence on the screen, not in a tooltip", async () => {
    await mount();
    expect(host.textContent).toContain("Snap a find to see what it is and what it sells for on eBay");
    expect(host.textContent).toContain("Filming a shelf sends still frames only, never the sound.");
    expect(host.querySelector("[title]")).toBeNull();
  });
});

describe("when a scan does not finish", () => {
  it("a dropped upload keeps the photo and Try again finishes the scan", async () => {
    const calls = [];
    let uploads = 0;
    await mount(calls, {
      upload: () => (++uploads === 1 ? dropped() : json({ session_id: "sess42" })),
    });
    await pick("image/*", photo());

    expect(text()).toContain("The connection dropped");
    expect(text()).toContain("Your photo is kept here.");
    expect(text()).not.toContain("Nothing scanned yet");
    expect(text()).not.toMatch(/doing it twice|Scan error/);
    expect(host.querySelector('img[alt="The photo you took"]')).toBeTruthy();
    expect(document.activeElement.textContent).toBe("The connection dropped");

    await press("Try again");
    expect(text()).toContain("Pyrex Spring Blossom bowl");
    expect(calls.filter((c) => c.path === "/api/upload")).toHaveLength(2);
  });

  it("a timed-out identify is not a nothing-found, and is looked for before it runs again",
     async () => {
       // Timed out the way it happens: identify never answers, and the
       // request layer's own deadline (MODEL_TIMEOUT_MS) ends the wait. An
       // AbortError that the deadline did not cause is a dropped connection
       // to lib/api, not a timeout.
       const calls = [];
       await mount(calls, { identify: hangsUntilAborted, row: true });
       vi.useFakeTimers({ shouldAdvanceTime: true });
       try {
         await pick("image/*", photo());
         await act(async () => { await vi.advanceTimersByTimeAsync(MODEL_TIMEOUT_MS + 1000); });
         await flush();
       } finally {
         vi.useRealTimers();
       }

       expect(text()).toContain("That took too long");
       expect(text()).toContain("isn't a “nothing found”");

       await press("Try again");
       // The answer was on the server: no second upload, no second identify.
       expect(text()).toContain("Pyrex Spring Blossom bowl");
       expect(calls.filter((c) => c.path === "/api/upload")).toHaveLength(1);
       expect(calls.filter((c) => c.path === "/api/identify")).toHaveLength(1);
       expect(calls.some((c) => c.path === "/api/listings/sess42")).toBe(true);
     });

  it("a lost identify is still looked for first after a Try again that met no signal",
     async () => {
       // The answer dropped on the way back, the seller tapped Try again
       // while the phone was still offline, and again once it had signal.
       // The offline retry must not forget that identify had already been
       // asked: running it blind is a second charge for one photo.
       const calls = [];
       let identifies = 0;
       await mount(calls, {
         identify: () => (++identifies === 1 ? dropped()
           : json({ listing: { ...LISTING }, confidence: "high" })),
         row: true,
       });
       await pick("image/*", photo());
       expect(text()).toContain("The connection dropped");

       await act(async () => { reportDevice(false); });
       await flush();
       await press("Try again");
       expect(text()).toContain("You're offline");

       await act(async () => { reportDevice(true); });
       await flush();
       await press("Try again");
       expect(text()).toContain("Pyrex Spring Blossom bowl");
       expect(calls.filter((c) => c.path === "/api/identify")).toHaveLength(1);
       expect(calls.some((c) => c.path === "/api/listings/sess42")).toBe(true);
     });

  it("a lost answer the seller moved on from stays in the trip, and Check again finds it",
     async () => {
       // Nobody waits in an aisle for a lost answer: they scan the next
       // item. The first scan has to stay findable, say only what is true
       // (the app did not close), and be checked for without a second
       // identify.
       const calls = [];
       let uploads = 0;
       let identifies = 0;
       await mount(calls, {
         upload: () => json({ session_id: ++uploads === 1 ? "sess42" : "sess43" }),
         identify: () => (++identifies === 1 ? dropped()
           : json({ listing: { ...LISTING, title: "Fire-King jadeite mug" }, confidence: "high" })),
         row: true,
       });
       await pick("image/*", photo());
       expect(text()).toContain("The connection dropped");

       await pick("image/*", photo());
       expect(text()).toContain("Fire-King jadeite mug");
       expect(text()).toContain("This scan was interrupted");
       expect(text()).toContain("The answer didn't come back.");
       expect(text()).not.toContain("The app closed");

       await press("Check again");
       expect(text()).toContain("Pyrex Spring Blossom bowl");
       expect(text()).not.toContain("This scan was interrupted");
       expect(calls.filter((c) => c.path === "/api/identify")).toHaveLength(2);
     });

  it("offline, sends nothing, keeps the photo, and scans it once there is signal", async () => {
    const calls = [];
    await mount(calls);
    await act(async () => { reportDevice(false); });
    await flush();
    expect(text()).toContain("You're offline");
    expect(host.querySelector('img[src="/brand/mobile/offline.webp"]')).toBeTruthy();

    await pick("image/*", photo());
    expect(calls.some((c) => c.path === "/api/upload")).toBe(false);
    expect(text()).toContain("It hasn't been sent.");
    expect(host.querySelector('img[alt="The photo you took"]')).toBeTruthy();

    await act(async () => { reportDevice(true); });
    await flush();
    expect(text()).toContain("You're back online");
    await press("Try again");
    expect(text()).toContain("Pyrex Spring Blossom bowl");
  });

  it("a server without AI keys never shows its configuration to the seller", async () => {
    await mount([], {
      identify: () => json({ detail: "No vision backend is configured (set GOOGLE_API_KEY "
        + "or ANTHROPIC_API_KEY); cannot identify images." }, 400),
    });
    await pick("image/*", photo());

    expect(text()).toContain("Scanning isn't available right now");
    expect(text()).not.toMatch(/GOOGLE_API_KEY|ANTHROPIC_API_KEY|vision backend/);
  });

  it("offers no scan at all when the server has no AI, and says why", async () => {
    await mount([], { health: { anthropic_configured: false, google_ai_configured: false,
                                taxonomy_configured: true } });
    expect(text()).toContain("Scanning isn't available right now");
    expect(button("Scan an item")).toBeUndefined();
  });

  it("signed out with billing on asks to sign in before uploading, then scans the kept photo",
     async () => {
       const calls = [];
       await mount(calls, { signedOut: true, tokens: true });
       await pick("image/*", photo());

       expect(calls.some((c) => c.path === "/api/upload")).toBe(false);
       expect(text()).toContain("Sign in to scan");

       await signInThroughTheDialog();
       expect(calls.filter((c) => c.path === "/api/auth/login")).toHaveLength(1);
       expect(calls.filter((c) => c.path === "/api/upload")).toHaveLength(1);
       expect(text()).toContain("Pyrex Spring Blossom bowl");
     });

  it("while the sign-in dialog is open the scan bar is as out of reach as the rest of the app",
     async () => {
       // The bar is pinned outside the screen, and it used to sit in <body>
       // beside the toasts, where the dialog's inert did not reach: a screen
       // reader's swipe walked out of the sign-in dialog onto "Scan an item"
       // behind it. jsdom keeps only the attribute, so this pins where it is.
       await mount([], { signedOut: true, tokens: true });
       await pick("image/*", photo());
       await act(async () => { await new Promise((r) => requestAnimationFrame(r)); });
       expect(document.body.querySelector('input[type="password"]')).toBeTruthy();
       const bar = () => document.body.querySelector("[data-scan-bar]");
       expect(bar()).toBeTruthy();
       expect(bar().closest("[inert]")).toBeTruthy();

       await signInThroughTheDialog();
       expect(text()).toContain("Pyrex Spring Blossom bowl");
       expect(bar()).toBeTruthy();
       expect(bar().closest("[inert]")).toBeNull();
     });

  it("Stop stops the scan and keeps the photo", async () => {
    await mount([], {
      identify: (calls, init) => new Promise((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(
          Object.assign(new Error("aborted"), { name: "AbortError" })));
      }),
    });
    await pick("image/*", photo());
    expect(status()).toContain("Working out what it is…");

    await press("Stop");
    expect(text()).toContain("Scan stopped");
    expect(button("Try again")).toBeTruthy();
    expect(host.querySelector('img[alt="The photo you took"]')).toBeTruthy();
  });
});

describe("keeping the scan", () => {
  it("a result survives leaving Shop Mode and coming back", async () => {
    await mount();
    await pick("image/*", photo());
    await leaveAndComeBack();

    expect(host.textContent).toContain("Pyrex Spring Blossom bowl");
    expect(host.textContent).toContain("Typically sold for $30–$55");
    // Coming back does not take focus: the seller tapped a tab, not a scan.
    expect(document.activeElement?.tagName).not.toBe("H2");
  });

  it("Scan next keeps the previous result in this trip", async () => {
    let scans = 0;
    await mount([], {
      upload: () => json({ session_id: `sess${++scans}` }),
      identify: (calls) => json({
        listing: { ...LISTING, title: scans === 1 ? "Pyrex Spring Blossom bowl" : "Brass candlestick" },
        confidence: "medium",
      }),
    });
    await pick("image/*", photo());
    expect(button("Scan next")).toBeTruthy();
    await pick("image/*", photo());

    expect(document.activeElement.textContent).toBe("Brass candlestick");
    expect(text()).toContain("This trip");
    const trip = host.querySelector('[aria-labelledby="shop-trip-heading"]');
    expect(trip.textContent).toContain("Pyrex Spring Blossom bowl");
    expect(trip.textContent).toContain("Sold $30–$55");

    // And tapping it brings it back.
    const row = [...trip.querySelectorAll("button")].find((b) => b.textContent.includes("Pyrex"));
    await act(async () => { row.click(); });
    await flush(2);
    expect(document.activeElement.textContent).toBe("Pyrex Spring Blossom bowl");
  });

  it("a reload brings this account's trip back", async () => {
    await mount();
    await pick("image/*", photo());
    act(() => root.unmount());
    host.remove();
    resetScanSessionForTests();   // memory gone; the device's copy stays

    await mount();
    expect(host.textContent).toContain("Pyrex Spring Blossom bowl");
    expect(host.textContent).toContain("Sold prices");
  });

  it("another account on this phone does not see the previous trip", async () => {
    localStorage.setItem(`${TRIP_PREFIX}99`, JSON.stringify({
      v: 1, current: "old", entries: [{ id: "old", at: Date.now(), state: "done",
                                        title: "Someone else's teapot", priced: "skipped" }],
    }));
    await mount();
    expect(host.textContent).not.toContain("Someone else's teapot");
    expect(localStorage.getItem(`${TRIP_PREFIX}99`)).toBeNull();
  });
});

describe("saving a find", () => {
  it("Save to Finds keeps the seller in Shop Mode and says where it went", async () => {
    const calls = [];
    await mount(calls);
    await pick("image/*", photo());
    await press("Save to Finds");

    const add = calls.find((c) => c.path === "/api/inventory/add");
    expect(add.body.session_id).toBe("sess42");
    // The whole record the scan made, not the trip's text-only copy.
    expect(add.body.listing.title).toBe("Pyrex Spring Blossom bowl");
    expect(add.body.listing.description).toBe("A bowl.");
    expect(text()).toContain("Saved to Finds. It's on the Manage tab when you're ready to list.");
    expect(text()).not.toContain("Sell tab");
    expect(probe()).not.toContain("tab=finds");
    expect(host.textContent).toContain("Pyrex Spring Blossom bowl");
    // The saved record is not written again from here; where to add what
    // was paid is said instead.
    expect(host.textContent).toContain("You can add what you paid later, from the find on the Manage tab.");
    expect([...host.querySelectorAll("input")].some((i) => i.getAttribute("inputmode") === "decimal")).toBe(false);
  });

  it("the toast's View waits for the reload, so the Finds tab exists when it gets there",
     async () => {
       let release;
       const held = new Promise((r) => { release = r; });
       const calls = [];
       await mount(calls, { hold: { listings: held } });
       await pick("image/*", photo());
       await press("Save to Finds");
       await press("View");

       // Mid-reload: jumping here is what put the seller on a tab the tab
       // bar was still filtering out, because the Finds count was zero.
       expect(probe()).not.toContain("tab=finds");

       await act(async () => { release(); });
       await flush(3);
       expect(probe()).toContain("tab=finds");
     });

  it("what the seller paid goes with the find, and the note says what it leaves out", async () => {
    const calls = [];
    await mount(calls);
    await pick("image/*", photo());

    const paid = [...host.querySelectorAll("input")].find((i) => i.getAttribute("inputmode") === "decimal");
    expect(paid).toBeTruthy();
    expect(paid.labels[0].textContent).toContain("You paid");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(paid, "8");
      paid.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(text()).toContain("Listing at $42 leaves about $34 over what you paid, before eBay fees and shipping.");
    expect(text()).not.toMatch(/potential profit/);

    await press("Save to Finds");
    expect(calls.find((c) => c.path === "/api/inventory/add").body.listing.purchase_price).toBe(8);
  });

  it("signed out, Save asks for the login and then finishes the save", async () => {
    const calls = [];
    await mount(calls, { signedOut: true });
    await pick("image/*", photo());
    await press("Save to Finds");
    expect(calls.some((c) => c.path === "/api/inventory/add")).toBe(false);

    await signInThroughTheDialog();
    // Before the fix the resumed save still saw nobody signed in and opened
    // the login again; the find was never added.
    expect(calls.filter((c) => c.path === "/api/auth/login")).toHaveLength(1);
    expect(calls.some((c) => c.path === "/api/inventory/add")).toBe(true);
    expect(text()).toContain("Saved to Finds");
  });

  it("says a failed save once, in the server's own words, and keeps the find", async () => {
    await mount([], { addFails: true });
    await pick("image/*", photo());
    await press("Save to Finds");

    const alert = host.querySelector('[role="alert"]');
    expect(alert.textContent).toContain("Couldn't save that to your inventory just now");
    expect(text()).not.toContain("Couldn't add to inventory");
    expect(text()).toContain("Pyrex Spring Blossom bowl");
    expect(button("Save to Finds")).toBeTruthy();
  });

  it("Start a listing opens the editor on the scanned item without uploading it again",
     async () => {
       const calls = [];
       await mount(calls);
       await pick("image/*", photo());
       await press("Start a listing");

       expect(calls.filter((c) => c.path === "/api/upload")).toHaveLength(1);
       expect(calls.some((c) => c.path === "/api/inventory/add")).toBe(true);
       expect(calls.some((c) => c.path === "/api/listings/sess42")).toBe(true);
       expect(probe()).toContain("view=new");
     });
});

describe("a shelf", () => {
  it("spends every frame the scan is allowed", async () => {
    const calls = [];
    await mount(calls);
    await pick("video/*", clip());

    // /api/shelf-scan reads files[:8] and charges per run, not per frame.
    expect(frameCalls).toEqual([8]);
    expect(calls.find((c) => c.path === "/api/shelf-scan").frames).toBe(8);
  });

  it("flags what is worth a closer look, where it was, and offers to scan it", async () => {
    await mount();
    await pick("video/*", clip());

    expect(text()).toContain("1 item worth a closer look");
    expect(text()).toContain("a brass lamp");
    expect(text()).toContain("top shelf");
    expect(button("Scan this item")).toBeTruthy();
    expect(document.activeElement.textContent).toContain("1 item worth a closer look");
  });

  it("a video it cannot read says so instead of waiting forever", async () => {
    frameCount = 0;
    const calls = [];
    await mount(calls);
    await pick("video/*", clip());

    expect(text()).toContain("We couldn't read that video");
    expect(calls.some((c) => c.path === "/api/shelf-scan")).toBe(false);
  });

  it("signed out with billing on asks to sign in before sending a frame, then scans the kept video",
     async () => {
       // The server reads every frame before it refuses a caller nobody
       // signed in, so the stills of the shelf used to go up for nothing.
       const calls = [];
       await mount(calls, { signedOut: true, tokens: true });
       await pick("video/*", clip());

       expect(calls.some((c) => c.path === "/api/shelf-scan")).toBe(false);
       expect(text()).toContain("Sign in to scan");

       await signInThroughTheDialog();
       expect(calls.filter((c) => c.path === "/api/shelf-scan")).toHaveLength(1);
       expect(text()).toContain("1 item worth a closer look");
     });

  it("a video the phone never finishes reading is given up on after twenty seconds",
     async () => {
       // What the deadline is for: a video the webview cannot decode never
       // answers at all. The test above answers at once with no frames,
       // which says nothing about a wait that never ends.
       frameCount = "never";
       const calls = [];
       await mount(calls);
       vi.useFakeTimers({ shouldAdvanceTime: true });
       try {
         await pick("video/*", clip());
         expect(status()).toContain("Picking still frames");
         await act(async () => { await vi.advanceTimersByTimeAsync(19000); });
         expect(status()).toContain("Picking still frames");
         await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
         await flush();
       } finally {
         vi.useRealTimers();
       }
       expect(text()).toContain("We couldn't read that video");
       expect(calls.some((c) => c.path === "/api/shelf-scan")).toBe(false);
     });

  it("Stop while the frames are being picked stops at once and keeps the video", async () => {
    // Picking frames took no signal, so Stop on a video that would never
    // decode did nothing until the deadline ran out.
    frameCount = "never";
    const calls = [];
    await mount(calls);
    await pick("video/*", clip());
    expect(status()).toContain("Picking still frames");

    await press("Stop");
    expect(text()).toContain("Scan stopped");
    expect(text()).toContain("Your video is kept here.");
    expect(button("Try again")).toBeTruthy();
    expect(calls.some((c) => c.path === "/api/shelf-scan")).toBe(false);
  });
});

describe("the camera", () => {
  it("turned off: says how to turn it on, and offers a photo from the library", async () => {
    // jsdom has no Permissions API; a phone whose camera was refused answers
    // "denied" for it (iOS 16+ WebKit, Android WebView, every desktop browser).
    const query = vi.fn(async () => ({ state: "denied", addEventListener() {}, removeEventListener() {} }));
    Object.defineProperty(navigator, "permissions", { value: { query }, configurable: true });
    try {
      await mount();
    } finally {
      delete navigator.permissions;
    }
    expect(query).toHaveBeenCalledWith({ name: "camera" });

    expect(text()).toContain("Camera access is off");
    expect(text()).toContain("Then come back here.");
    expect(host.querySelector('img[src="/brand/mobile/camera-permission.webp"]')).toBeTruthy();
    // Every picker now goes to the library: none asks for the camera.
    expect(input("image/*", { capture: true })).toBeUndefined();
    expect(button("Choose a photo")).toBeTruthy();
    // Shelf opens the library as well, and must not tell a screen reader to
    // film a pan the refused camera cannot take.
    const shelf = [...document.body.querySelectorAll("[data-scan-bar] button")]
      .find((b) => (b.getAttribute("aria-label") || "").startsWith("Shelf"));
    expect(shelf?.getAttribute("aria-label")).toBe("Shelf: choose a video of a shelf");

    await pick("image/*", photo());
    expect(text()).toContain("Pyrex Spring Blossom bowl");
  });
});
