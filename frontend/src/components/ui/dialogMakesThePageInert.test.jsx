/* While a dialog is open, nothing behind it can be reached -- by any means.
 *
 * The scrim stops a mouse and the Tab trap stops a keyboard. Neither stops a
 * screen reader's own cursor: VoiceOver and TalkBack move by swiping through
 * the page, and a swipe walked straight out of the dialog into the buttons
 * behind it, which could then be activated from underneath a modal. `inert`
 * is the browser's own answer to all three at once.
 *
 * Two things here that are easy to get wrong:
 *
 *   - a dialog opened OVER a dialog: the one underneath must be inert too,
 *     and must come back when the top one closes, while the app stays inert;
 *   - toasts and tips, which live in their own portals on <body>, must NOT
 *     be inert: a "Saved" that arrives while a dialog is open still has to
 *     be announced.
 *
 * jsdom does not implement inert's behaviour, only the attribute, so these
 * pin where the attribute is and is not.
 */
import { act, forwardRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Dialog } from "@/components/ui/Dialog";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// As in dialogKeepsFocusWhileTyping.test.jsx: cached per tag, forwards refs.
const motionTags = new Map();
vi.mock("framer-motion", () => ({
  AnimatePresence: ({ children }) => children,
  motion: new Proxy({}, {
    get: (_t, tag) => {
      if (!motionTags.has(tag)) {
        const Tag = tag;
        motionTags.set(tag, forwardRef(({ children, ...props }, ref) => {
          const clean = { ...props };
          for (const k of ["initial", "animate", "exit", "transition", "layout",
                           "whileHover", "whileTap", "variants"]) delete clean[k];
          return <Tag ref={ref} {...clean}>{children}</Tag>;
        }));
      }
      return motionTags.get(tag);
    },
  }),
}));

let app;        // stands in for index.html's <div id="root">
let reactRoot;

function show(element) {
  act(() => { reactRoot.render(element); });
}

const dialogs = () => [...document.body.querySelectorAll('[role="dialog"]')];
// The element Dialog portals to <body>: the scrim around the panel.
const scrimOf = (dialog) => dialog.parentElement;
const settle = () => act(async () => { await new Promise((r) => requestAnimationFrame(r)); });

beforeEach(() => {
  document.body.innerHTML = "";
  app = document.createElement("div");
  app.id = "root";
  document.body.appendChild(app);
  reactRoot = createRoot(app);
});

afterEach(() => {
  act(() => { reactRoot.unmount(); });
});

it("makes the app inert while open, and gives it back on close", async () => {
  show(<><button>Publish</button><Dialog open onClose={() => {}} title="Sure?">x</Dialog></>);
  await settle();
  expect(app.hasAttribute("inert")).toBe(true);
  expect(scrimOf(dialogs()[0]).hasAttribute("inert")).toBe(false);

  show(<><button>Publish</button><Dialog open={false} onClose={() => {}} title="Sure?">x</Dialog></>);
  expect(app.hasAttribute("inert")).toBe(false);
});

it("leaves the app alone when no dialog is open", () => {
  show(<Dialog open={false} onClose={() => {}} title="Sure?">x</Dialog>);
  expect(app.hasAttribute("inert")).toBe(false);
});

it("makes a dialog inert while another is open over it", async () => {
  const both = (confirmOpen) => (
    <>
      <Dialog open onClose={() => {}} title="Shipping">form</Dialog>
      <Dialog open={confirmOpen} onClose={() => {}} title="Discard changes?">sure?</Dialog>
    </>
  );
  show(both(true));
  await settle();
  const [under, top] = dialogs();
  expect(under.textContent).toContain("Shipping");
  expect(scrimOf(under).hasAttribute("inert")).toBe(true);
  expect(scrimOf(top).hasAttribute("inert")).toBe(false);
  expect(app.hasAttribute("inert")).toBe(true);

  // The confirm closes: the form underneath is usable again, the app is not.
  show(both(false));
  expect(dialogs()).toHaveLength(1);
  expect(scrimOf(dialogs()[0]).hasAttribute("inert")).toBe(false);
  expect(app.hasAttribute("inert")).toBe(true);
});

it("leaves toasts and tips, which live outside the app root, alone", async () => {
  const toast = document.createElement("div");
  toast.setAttribute("role", "status");
  document.body.appendChild(toast);
  show(<Dialog open onClose={() => {}} title="Sure?">x</Dialog>);
  await settle();
  expect(toast.hasAttribute("inert")).toBe(false);
});

it("gives focus back to what opened it, which must not still be inert", async () => {
  const Page = ({ open }) => (
    <><button id="opener">Delete</button><Dialog open={open} onClose={() => {}} title="Sure?">x</Dialog></>
  );
  show(<Page open={false} />);
  const opener = app.querySelector("#opener");
  opener.focus();
  show(<Page open />);
  await settle();
  expect(document.activeElement).toBe(dialogs()[0]);
  show(<Page open={false} />);
  expect(app.hasAttribute("inert")).toBe(false);
  expect(document.activeElement).toBe(opener);
});

it("keeps clear of the notch, the home indicator and the keyboard", async () => {
  show(<Dialog open onClose={() => {}} title="Sure?">x</Dialog>);
  await settle();
  const scrim = scrimOf(dialogs()[0]).className;
  expect(scrim).toContain("var(--safe-top)");
  expect(scrim).toContain("var(--safe-bottom)");
  expect(scrim).toContain("var(--keyboard-inset)");
});

it("fills a phone's screen when it holds real work, and only then", async () => {
  show(<Dialog open onClose={() => {}} title="Edit photo" fullOnMobile>x</Dialog>);
  await settle();
  expect(dialogs()[0].className).toContain("max-sm:min-h-full");
  expect(dialogs()[0].className).toContain("max-sm:rounded-none");

  show(<Dialog open onClose={() => {}} title="Sure?">x</Dialog>);
  await settle();
  expect(dialogs()[0].className).not.toContain("max-sm:min-h-full");
});
