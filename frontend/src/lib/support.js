/* Where a seller writes to for help. The one place the address lives.
 *
 * It used to be a personal inbox, typed into the Support link: a seller who
 * wrote in reached one person's private mail, and the store listings, the
 * marketing site and the app each named a different address. Everything in
 * the app that offers to put a seller in touch reads it from here.
 *
 * The pages the server renders (frontend/public/about.html, terms.html,
 * privacy-policy.html) are plain HTML and cannot import this; they carry the
 * same address by hand.
 */
export const SUPPORT_EMAIL = "support@thryftshop.com";

/** A mailto: link to support, with a subject line when one is given. */
export function supportMailto(subject) {
  const query = subject ? `?subject=${encodeURIComponent(subject)}` : "";
  return `mailto:${SUPPORT_EMAIL}${query}`;
}
