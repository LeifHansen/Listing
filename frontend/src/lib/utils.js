import { clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";
import { apiUrl } from "@/lib/platform";

// The type scale's own size names (styles/tokens.css: text-13, text-nav...).
//
// tailwind-merge resolves two classes that set the same property by keeping
// the later one, and it decides what `text-…` sets by the name alone. It
// knows Tailwind's sizes (text-sm, a size in square brackets) and takes every other
// `text-…` for a COLOUR -- so, untold, it read `text-13 text-ink` as two
// colours and deleted the size. Nothing fails when that happens: the element
// just renders at whatever size it inherits. These are the names it has to be
// told about, and utils.typeScale.test.js fails if the stylesheet grows one
// that is not here.
export const TYPE_SCALE = [
  "11", "12", "13", "14", "15", "16", "17", "19", "22", "28", "30", "nav", "bar",
];

const twMerge = extendTailwindMerge({
  extend: { theme: { text: TYPE_SCALE } },
});

export function cn(...inputs) {
  return twMerge(clsx(inputs));
}

// Guard against double-submits: without this a double-click or Enter-repeat
// fires the request twice (two AI charges, two drafts, or racing publishes).
const _inFlight = {};
export function once(key, fn) {
  return async (...args) => {
    if (_inFlight[key]) return;
    _inFlight[key] = true;
    try {
      return await fn(...args);
    } finally {
      _inFlight[key] = false;
    }
  };
}

export function mediaUrl(sessionId, name, bust) {
  // bust === true → always refetch; any other truthy value → stable version
  // key (cache holds until the value changes, e.g. a listing's updated_at).
  const v = bust === true ? `?v=${Date.now()}`
    : bust ? `?v=${encodeURIComponent(bust)}` : "";
  return apiUrl(`/media/${sessionId}/optimized/${name}${v}`);
}

// One formatter per currency: building one is the expensive part of
// formatting, and every card on a grid of thousands formats two or three
// amounts per render.
const moneyFormats = new Map();

export function formatMoney(n, currency = "USD") {
  if (n == null || n === "" || Number.isNaN(Number(n))) return null;
  try {
    let fmt = moneyFormats.get(currency);
    if (!fmt) {
      fmt = new Intl.NumberFormat("en-US", {
        style: "currency", currency, maximumFractionDigits: 2,
      });
      moneyFormats.set(currency, fmt);
    }
    return fmt.format(Number(n));
  } catch (e) {
    return `$${Number(n).toFixed(2)}`;
  }
}

// "2h ago" / "3d ago" — coarse on purpose; the exact time is in the tooltip.
// Shared by the notifications bell, the messages panel and the message thread;
// a third copy of this is where drift starts.
export function timeAgo(iso) {
  if (!iso) return "";
  const mins = Math.max(0, (Date.now() - Date.parse(iso)) / 60000);
  if (!Number.isFinite(mins)) return "";
  if (mins < 1) return "just now";
  if (mins < 60) return `${Math.floor(mins)}m ago`;
  if (mins < 60 * 24) return `${Math.floor(mins / 60)}h ago`;
  return `${Math.floor(mins / 1440)}d ago`;
}

// The other direction: "in 40m" / "in 3h" / "in 2d" for a deadline still
// ahead. "" for no deadline, an unreadable one, or one that has already
// passed — a lapsed deadline is not a countdown, and saying "in 0m" about it
// would be the app inventing time the seller does not have.
export function timeUntil(iso) {
  if (!iso) return "";
  const mins = (Date.parse(iso) - Date.now()) / 60000;
  if (!Number.isFinite(mins) || mins <= 0) return "";
  if (mins < 60) return `in ${Math.round(mins)}m`;
  if (mins < 60 * 24) return `in ${Math.round(mins / 60)}h`;
  return `in ${Math.round(mins / 1440)}d`;
}
