import { useId, useRef, useState } from "react";
import { motion } from "framer-motion";
import {
  LayoutDashboard, Camera, Tags, Store, CircleUserRound, MessageCircle,
  ShieldCheck, Moon, Sun, PanelLeftClose, PanelLeftOpen, LogOut, LogIn,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useApp } from "@/store";
import { isDraft } from "@/lib/listingsView";
import { useTabBar } from "@/lib/viewport";
import { BrandMark, BRAND_LOGO } from "@/components/BrandMark";

// Selling is two jobs, so it is two tabs. "Sell" used to be one screen with
// the upload box, the drafts strip and the whole listings manager stacked on
// it, which meant a seller came to it for one of those and scrolled past the
// other two every time -- the uploader was even folded down to a one-line bar
// to make room (see UploadPhase). List is where you MAKE something: photos in,
// drafts out. Manage is where you look after what you already made. The
// drafts-waiting badge rides List, where the drafts actually are.
//
// `new` is still List's id. It has always meant "start a listing" -- startNew,
// openListing, the batch starters and the TopBar button all target it -- and
// renaming it would churn a dozen call sites to say the same thing.
const NAV = [
  { id: "dashboard", label: "Home", icon: LayoutDashboard },
  { id: "shop", label: "Shop", icon: Store },
  { id: "new", label: "List", icon: Camera },
  // Tags, not another grid: the four-square icon Home already wears is
  // indistinguishable from it at 19px, and two nav entries sharing one glyph
  // make a nav that has to be read rather than glanced at.
  { id: "manage", label: "Manage", icon: Tags },
  { id: "messages", label: "Messages", icon: MessageCircle },
  // "Account", in both bars. The screen is where the seller's eBay account,
  // their login, their privacy choices and their defaults live; on a phone it
  // is also the only place Log out is. "Settings" under a cog said less than
  // that, and gave the fifth tab a label two characters too long for a 320px
  // screen. The id stays `settings` -- openSettings, old links and the
  // history entries all say it -- and the screen's own heading keeps the
  // word, as "Account & settings", for every sentence in the app that sends
  // someone "to Settings".
  { id: "settings", label: "Account", icon: CircleUserRound },
];

// `list` and `ebay` are older names for two of the screens above (see VIEWS
// in App.jsx). Whichever name got someone there, the same entry is current.
const ALIASES = { list: "new", ebay: "settings" };
const currentNavId = (view) => ALIASES[view] || view;

// The operator console — appended to the sidebar only for a superadmin
// (the server re-checks the role on every /api/admin call, so this gates
// what renders, never what is reachable). Deliberately NOT in BottomNav:
// the console is a desktop tool, and the thumb bar is full.
const ADMIN_NAV = { id: "admin", label: "Admin", icon: ShieldCheck };

const byId = (id) => NAV.find((n) => n.id === id);

/** What tapping a nav entry does -- one answer for the sidebar and the thumb
 *  bar, which used to carry a copy each.
 *
 *  A nav tap means "show me that screen", and for the two selling tabs that
 *  is not the same as switching `view`: both render the editor whenever a
 *  listing is open (see EDITOR_VIEWS in the store), so with a session left
 *  behind, a bare setView("manage") put the EDITOR on Manage instead of the
 *  listings. That is how a seller who had just posted a batch tapped Manage
 *  to look at it and got the last listing back, open for editing -- the
 *  success screen is editor state, so the remount on the way over dropped it
 *  and showed the now-live listing as a form. List already closed the open
 *  listing on the way in (startNew); Manage does the same. The listing
 *  stays saved as it last was, exactly as it does for List. */
function useNavTo() {
  const { view, setView, startNew, openListings } = useApp();
  return (id) => {
    // Tapping the tab you are already on means "back to the top of it" on
    // both phone platforms. (A change of screen scrolls to the top by itself,
    // in App.)
    if (currentNavId(view) === id) {
      try {
        window.scrollTo({ top: 0, behavior: "smooth" });
      } catch {
        window.scrollTo(0, 0);
      }
    }
    if (id === "new") startNew();
    else if (id === "manage") openListings();
    else setView(id);
  };
}

/** What each nav entry has waiting, for both bars.
 *
 *  Drafts are the List tab's, so the drafts-waiting count badges List.
 *  Manage deliberately carries NO count: a seller with 355 live listings
 *  would get "355" in a pill built for two digits, and a number that never
 *  changes is not news. A badge there would have to mean something needs
 *  doing, which is a different count than "everything you have". */
function useNavCounts() {
  const { listingsState, messages } = useApp();
  return {
    new: listingsState.items.filter(isDraft).length,
    messages: messages.unread,
  };
}

const APP_VERSION = "v2.0";

function Brand({ collapsed }) {
  const [imgOk, setImgOk] = useState(true);
  if (collapsed) {
    return (
      <div className="flex items-center justify-center h-12">
        <BrandMark />
      </div>
    );
  }
  return (
    <div className="flex items-center px-2 h-14">
      {imgOk ? (
        <img
          src={BRAND_LOGO}
          alt="Thryft Shop"
          onError={() => setImgOk(false)}
          className="h-14 w-auto object-contain"
        />
      ) : (
        <span className="font-display font-bold text-19 text-ink whitespace-nowrap">
          Thryft <span className="text-blue-ink">Shop</span>
        </span>
      )}
    </div>
  );
}

function NavItem({ item, active, collapsed, badge, onClick }) {
  const Icon = item.icon;
  return (
    <button
      type="button"
      onClick={onClick}
      title={collapsed ? item.label : undefined}
      aria-current={active ? "page" : undefined}
      className={cn(
        "relative flex items-center gap-3 w-full min-h-11 px-3 rounded-button",
        "text-sm font-semibold transition-colors duration-150 cursor-pointer",
        active ? "text-blue-ink" : "text-ink-secondary hover:text-ink hover:bg-bg-sunken",
        collapsed && "justify-center px-0",
      )}
    >
      {active && (
        <motion.span
          layoutId="sidebar-active"
          transition={{ duration: 0.22, ease: "easeOut" }}
          className="absolute inset-0 rounded-button bg-blue-soft"
          aria-hidden
        />
      )}
      <Icon size={19} strokeWidth={2} className="relative shrink-0" aria-hidden />
      {!collapsed && <span className="relative flex-1 text-left">{item.label}</span>}
      {!collapsed && badge != null && badge > 0 && (
        <span className="relative rounded-full bg-blue text-on-accent text-11 font-bold px-1.5 min-w-5 h-5 grid place-items-center">
          {badge}
        </span>
      )}
    </button>
  );
}

// Sidebar — rounded, floating, detached from the screen edges. Hidden on
// mobile (BottomNav takes over there).
export function Sidebar() {
  const { view, dark, toggleDark, user, openAuth, logout,
    ebay, isSuperadmin } = useApp();
  const navTo = useNavTo();
  const counts = useNavCounts();
  const [collapsed, setCollapsed] = useState(false);
  const current = currentNavId(view);

  // Messaging is a limited-release integration: with it off there is nothing
  // behind the entry, so don't offer one.
  const visible = NAV.filter(
    (n) => n.id !== "messages" || ebay.messaging_enabled);
  const items = isSuperadmin ? [...visible, ADMIN_NAV] : visible;

  return (
    <motion.aside
      animate={{ width: collapsed ? 76 : 248 }}
      transition={{ duration: 0.2, ease: "easeOut" }}
      className={cn(
        "hidden desk:flex flex-col sticky self-start m-4 mr-0 shrink-0",
        "top-[max(1rem,var(--safe-top))]",  // clear the notch in the native shell (iPad)
        "ml-[max(1rem,var(--safe-left))]",
        "max-h-[calc(100dvh-2rem)] bg-card border border-line rounded-card shadow-float p-3",
      )}
    >
      <Brand collapsed={collapsed} />

      <nav className="flex flex-col gap-1 mt-4 flex-1 overflow-y-auto" aria-label="Main">
        {items.map((item) => (
          <NavItem
            key={item.id}
            item={item}
            collapsed={collapsed}
            active={current === item.id}
            badge={counts[item.id]}
            onClick={() => navTo(item.id)}
          />
        ))}
      </nav>

      <div className="border-t border-line pt-3 mt-3 flex flex-col gap-1">
        {user ? (
          <button
            type="button"
            onClick={logout}
            title={`Log out ${user.email}`}
            className={cn(
              "flex items-center gap-3 min-h-11 px-2 rounded-button text-sm",
              "hover:bg-bg-sunken transition-colors duration-150 cursor-pointer",
              collapsed && "justify-center px-0",
            )}
          >
            <span className="grid place-items-center size-8 rounded-full bg-green-soft text-success-ink font-display font-bold text-xs uppercase shrink-0">
              {(user.display_name || user.email).slice(0, 2)}
            </span>
            {!collapsed && (
              <span className="flex-1 min-w-0 text-left">
                <span className="block truncate font-semibold text-ink text-13">
                  {user.display_name || user.email}
                </span>
                <span className="text-xs text-ink-faint inline-flex items-center gap-1">
                  <LogOut size={11} aria-hidden /> Log out
                </span>
              </span>
            )}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => openAuth()}
            className={cn(
              "flex items-center gap-3 min-h-11 px-3 rounded-button text-sm font-semibold",
              "text-blue-ink hover:bg-blue-soft transition-colors duration-150 cursor-pointer",
              collapsed && "justify-center px-0",
            )}
          >
            <LogIn size={19} aria-hidden />
            {!collapsed && "Log in"}
          </button>
        )}

        <div className={cn("flex items-center gap-1", collapsed && "flex-col")}>
          <button
            type="button"
            onClick={toggleDark}
            aria-label={dark ? "Switch to light mode" : "Switch to dark mode"}
            className="grid place-items-center size-11 rounded-button text-ink-secondary hover:bg-bg-sunken hover:text-ink transition-colors duration-150 cursor-pointer"
          >
            {dark ? <Sun size={18} aria-hidden /> : <Moon size={18} aria-hidden />}
          </button>
          <button
            type="button"
            onClick={() => setCollapsed((c) => !c)}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            className="grid place-items-center size-11 rounded-button text-ink-secondary hover:bg-bg-sunken hover:text-ink transition-colors duration-150 cursor-pointer"
          >
            {collapsed ? <PanelLeftOpen size={18} aria-hidden /> : <PanelLeftClose size={18} aria-hidden />}
          </button>
          {!collapsed && <span className="ml-auto pr-2 text-11 text-ink-faint font-medium">{APP_VERSION}</span>}
        </div>
      </div>
    </motion.aside>
  );
}

// What a count on a tab is a count OF, for the people who cannot see the
// badge and for the ones who can and wonder.
const BADGE_MEANS = {
  new: (n) => `${n} ${n === 1 ? "draft" : "drafts"} waiting`,
};

/* BottomNav — the phone shell's tab bar: Home, Shop, List, Manage, Account.
 *
 * Five targets, each a fifth of the bar wide and at least 56px tall, each
 * with its name written under its icon. List is one of the five rather than
 * a button squeezed between four: it is drawn as the raised centre of the
 * bar because starting a listing is the thing this app is for, and it says
 * "List" underneath because a camera in a circle does not.
 *
 * The bar floats clear of the home indicator (one allowance for it, in
 * `bottom`, and none inside the card), tells the rest of the app how far up
 * the screen it reaches (useTabBar), and is not there at all while the
 * keyboard is up or a full-screen flow is open -- see `keyboard:` and
 * `immersive:` in styles/tokens.css.
 */
export function BottomNav() {
  const { view } = useApp();
  const navTo = useNavTo();
  const counts = useNavCounts();
  const bar = useRef(null);
  const id = useId();
  useTabBar(bar);
  const current = currentNavId(view);
  // Reference by id (not index) so reordering NAV never scrambles the bar.
  // The order tracks the sidebar's with one constraint of its own -- `new`
  // holds the middle slot, because it is drawn as the raised centre of the
  // bar and is lopsided anywhere else. Messages is not here: five is what
  // fits, and its way in on a phone is the app bar (see MobileHeader).
  const items = ["dashboard", "shop", "new", "manage", "settings"].map(byId);
  return (
    <>
    {/* The page fades out behind the bar instead of showing through the gap
        between it and the bottom of the screen (the home indicator's strip
        on an iPhone), where a slice of a card read as a rendering fault. */}
    <div
      aria-hidden
      className={cn(
        "desk:hidden immersive:hidden keyboard:hidden fixed inset-x-0 bottom-0 z-40",
        "h-[calc(var(--tabbar-space)+0.75rem)] pointer-events-none",
        "bg-linear-to-t from-bg from-45% to-transparent",
      )}
    />
    <nav
      ref={bar}
      aria-label="Main"
      data-shell="tabbar"
      className={cn(
        "desk:hidden immersive:hidden keyboard:hidden fixed z-40",
        "left-[max(0.5rem,var(--safe-left))] right-[max(0.5rem,var(--safe-right))]",
        "bottom-[max(0.5rem,var(--safe-bottom))]",
        "bg-card border border-line-strong rounded-card shadow-float p-1",
        "grid grid-cols-5 items-end",
      )}
    >
      {items.map((item) => {
        const Icon = item.icon;
        const active = current === item.id;
        const isNew = item.id === "new";
        const count = counts[item.id] || 0;
        const means = count > 0 && BADGE_MEANS[item.id]?.(count);
        const badgeId = `${id}-${item.id}`;
        return (
          <button
            key={item.id}
            type="button"
            // The name is the label alone, whatever is waiting: "List" is
            // what a seller asks a voice assistant to tap. The count is the
            // button's description, read after it.
            aria-label={item.label}
            aria-describedby={means ? badgeId : undefined}
            aria-current={active ? "page" : undefined}
            onClick={() => navTo(item.id)}
            className={cn(
              "group relative flex flex-col items-center justify-end gap-1 min-w-0 min-h-14",
              "px-0.5 pt-1.5 pb-1 rounded-[16px] cursor-pointer select-none",
              "text-nav leading-none tracking-tight transition-colors duration-150",
              active ? "font-bold text-blue-ink" : "font-semibold text-ink-secondary",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "relative grid place-items-center shrink-0 transition-colors duration-150",
                isNew
                  // Raised out of the bar; the ring is the card's own colour,
                  // so it reads as a notch cut for it in both themes.
                  ? "size-12 -mt-6 rounded-full bg-blue text-on-accent shadow-float ring-4 ring-card"
                  // The current tab is a filled pill AND a heavier label, so
                  // it is not told apart by colour alone.
                  : cn("h-8 w-14 max-w-full rounded-full", active && "bg-blue-soft"),
              )}
            >
              <Icon size={isNew ? 24 : 22} strokeWidth={active || isNew ? 2.4 : 2} />
              {means && (
                // The number is drawn from data-count rather than written as
                // text. It is not part of the tab's label — a seller says
                // "List", not "3 List" — and the description below already
                // tells a screen reader what the number is a number of.
                <span
                  data-count={count > 99 ? "99+" : count}
                  className={cn(
                    "absolute -top-1 -right-1 grid place-items-center min-w-5 h-5 px-1 rounded-full",
                    "bg-yellow text-on-yellow ring-2 ring-card font-display text-11 font-bold tabular-nums",
                    "after:content-[attr(data-count)]",
                  )}
                />
              )}
            </span>
            <span className="max-w-full truncate">{item.label}</span>
            {means && <span id={badgeId} hidden>{means}</span>}
          </button>
        );
      })}
    </nav>
    </>
  );
}
