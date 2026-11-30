import { act } from "react";

/**
 * Opens every folded row of a batch at the review step (AiNotesStep), the way
 * a seller taps one open to reach its photos, its box and its buttons. A batch
 * starts with every row folded to its name, a line and a price, so a test of
 * what is INSIDE a row opens it first — and again after anything that brings
 * new rows on screen (a merge, a re-render with other items).
 */
export async function openRows(host) {
  const folded = [...host.querySelectorAll(
    'button[aria-expanded="false"][aria-controls*="-item-"]')];
  for (const row of folded) {
    await act(async () => { row.click(); });
  }
}

/**
 * Tells the AI about one line at the review step the way a seller does: press
 * that line's Retry (or Add notes, without Google), type into the dialog it
 * opens, and send it. `index` is the line's position on screen, from 0.
 */
export async function tellTheAi(index, text) {
  const opener = [...document.body.querySelectorAll("button")].find((b) => {
    const label = b.getAttribute("aria-label") || "";
    return label === `Retry item ${index + 1}`
      || label === `Add notes for item ${index + 1}`;
  });
  if (!opener) throw new Error(`no Retry on line ${index + 1}`);
  await act(async () => { opener.click(); });
  const dialogs = [...document.body.querySelectorAll('[role="dialog"]')];
  const dialog = dialogs[dialogs.length - 1];
  const box = dialog.querySelector("textarea");
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype, "value").set;
  await act(async () => {
    setter.call(box, text);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const send = [...dialog.querySelectorAll("button")]
    .find((b) => ["Retry", "Save notes"].includes(b.textContent.trim()));
  await act(async () => { send.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

/** Types a price into one line's price box (`index` from 0). */
export async function typePrice(index, text) {
  const target = [...document.body.querySelectorAll('input[inputmode="decimal"]')][index];
  if (!target) throw new Error(`no price box on line ${index + 1}`);
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype, "value").set;
  await act(async () => {
    setter.call(target, text);
    target.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
