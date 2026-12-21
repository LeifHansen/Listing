/* Correcting a sold listing's figures changes those figures and nothing else.
 *
 * The sold archive lets the seller fix two numbers -- what the item went for
 * and what it cost -- and the save behind it sent this screen's whole copy
 * of the record. Anything that had changed on the server since the screen
 * opened (a note added on the desktop, the sale amount eBay reported late)
 * went back to the screen's old copy without a word (audit ED-01). There is
 * no narrower door for a sold record yet, so the save is the record as the
 * server holds it, with the two figures laid on.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { useListingForm } from "./useListingForm";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function answer(body, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300, status,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

function Probe({ onValue }) {
  const app = useApp();
  const form = useListingForm();
  useEffect(() => { onValue({ app, form }); });
  return null;
}

let root;
let host;

async function openSold(listing, server) {
  const saves = [];
  vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
    const path = String(url);
    if (path === "/api/save/s1") {
      saves.push(JSON.parse(opts.body));
      return answer({ ok: true });
    }
    if (path === "/api/listings/s1") return server();
    return answer({});
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  let value = null;
  await act(async () => {
    root.render(
      <ToastProvider><AppProvider><Probe onValue={(v) => { value = v; }} /></AppProvider></ToastProvider>,
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  await act(async () => { value.app.setSession({ sessionId: "s1", status: "sold", listing }); });
  return { get: () => value, saves };
}

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("saving a sold listing's figures", () => {
  it("lays the two figures on the record as the server holds it", async () => {
    const { get, saves } = await openSold(
      { title: "Wool coat", description: "Old notes", sold_price: 40, purchase_price: 5 },
      () => answer({ id: "s1", status: "sold", listing: {
        title: "Wool coat", description: "Notes added on the desktop",
        sold_price: 40, purchase_price: 5 } }),
    );
    await act(async () => { get().form.set("sold_price", "45"); });
    await act(async () => { await get().form.saveSaleFigures(); });

    expect(saves).toHaveLength(1);
    expect(saves[0].sold_price).toBe(45);
    expect(saves[0].purchase_price).toBe(5);
    expect(saves[0].description).toBe("Notes added on the desktop");
    expect(document.body.textContent).toContain("Sale figures saved.");
  });

  it("saves nothing, and says so, when the record can't be read", async () => {
    const { get, saves } = await openSold(
      { title: "Wool coat", description: "Old notes", sold_price: 40, purchase_price: 5 },
      () => answer({ detail: "Something went wrong on our side." }, 500),
    );
    await act(async () => { get().form.set("sold_price", "45"); });
    await act(async () => { await get().form.saveSaleFigures(); });

    expect(saves).toHaveLength(0);
    expect(document.body.textContent).toContain("Couldn't save");
    // The figure typed is still on screen to try again with.
    expect(get().form.form.sold_price).toBe("45");
  });
});
