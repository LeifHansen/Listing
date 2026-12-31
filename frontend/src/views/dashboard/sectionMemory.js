/* Which of Home's folded sections a seller keeps open, per account.
 *
 * On a phone, Insights and Suggestions start folded: they are worth having
 * and not worth scrolling past every morning. A seller who opens one has
 * said they want it, so it stays open on the next visit — for them. Not for
 * whoever uses the phone next: the choice is kept under the account's own
 * key, `thryft-u:<userId>:home-sections`, the shape lib/localPrefs uses for
 * everything that belongs to a seller rather than to the device, so the
 * sweep that runs when a seller signs out takes it with the rest.
 *
 * Bounded: only the sections Home has are ever written, as booleans, and a
 * value that is anything else is ignored rather than trusted.
 */
export const SECTIONS = Object.freeze(["insights", "suggestions"]);

const NAME = "home-sections";

export function sectionsKey(userId) {
  if (userId === null || userId === undefined || userId === "") return null;
  return `thryft-u:${userId}:${NAME}`;
}

function clean(value) {
  const out = {};
  if (!value || typeof value !== "object") return out;
  for (const id of SECTIONS) {
    if (typeof value[id] === "boolean") out[id] = value[id];
  }
  return out;
}

export function readOpenSections(userId) {
  const key = sectionsKey(userId);
  if (!key) return {};
  try {
    return clean(JSON.parse(localStorage.getItem(key) || "{}"));
  } catch (e) {
    return {};
  }
}

/** Records one section's state and returns what is now kept. Nothing is
 *  written for a signed-out visitor: there is no account to keep it under. */
export function rememberSection(userId, id, open) {
  const key = sectionsKey(userId);
  if (!key || !SECTIONS.includes(id)) return {};
  const next = { ...readOpenSections(userId), [id]: !!open };
  try {
    localStorage.setItem(key, JSON.stringify(next));
  } catch (e) { /* private mode or a full disk: it stays open for this visit */ }
  return next;
}
