/* The link in a "Reset your password" email: /?reset=1#token=<token>
 * (backend/routers/auth.py _send_reset_link).
 *
 * The token is a key to the account for as long as it lives, so it is taken
 * out of the address bar the moment the app starts -- before the screen
 * history writes the address into its entries, and before anything that
 * reports errors or copies a link could read it -- and kept only here, in
 * memory, until the seller has used it or closed the dialog. A reload after
 * that finds a plain address, and the link (single-use, short-lived) has to
 * come from the email again.
 *
 * `token` is "" for a link that arrived without one (a mail client that cut
 * the address at the #): the dialog still opens, to say the link did not
 * work and offer a new one, rather than the seller landing on the app with
 * nothing said at all.
 */

let held = null;

/** Read the reset link out of the address, strip it, and hold the token. */
export function captureResetLink(win = typeof window !== "undefined" ? window : null) {
  const loc = win?.location;
  if (!loc) return;
  const query = new URLSearchParams(loc.search || "");
  if (query.get("reset") !== "1") return;
  const hash = new URLSearchParams(String(loc.hash || "").replace(/^#/, ""));
  held = { token: hash.get("token") || "" };
  query.delete("reset");
  const rest = query.toString();
  try {
    win.history?.replaceState?.(win.history.state, "",
      `${loc.pathname}${rest ? `?${rest}` : ""}`);
  } catch {
    // An address that cannot be rewritten still has its token held here;
    // the dialog works either way.
  }
}

/** The held token ("" for a link without one), or null when there is none. */
export function resetLinkToken() {
  return held ? held.token : null;
}

/** Let go of it: used, or the seller closed the dialog. */
export function forgetResetLink() {
  held = null;
}
