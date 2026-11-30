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
