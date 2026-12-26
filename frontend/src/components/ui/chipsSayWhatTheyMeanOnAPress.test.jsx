/* The chips in components/ui/badges.jsx, as a phone and a screen reader meet
 * them.
 *
 * What a chip meant beyond its words -- what "AI: low" asks the seller to
 * check, what an auction's opening bid and length are, what an eBay import
 * can and cannot change -- lived in a `title`, which a finger has no way to
 * open. A chip can now be the button that opens it (`explain`, `detail`),
 * wherever it is not already inside a button. The editor's confidence badge
 * does that by default, and it stopped saying "medium" for a level the AI
 * never gave. The "Bid" before an auction's price was faded to 2.2:1, and
 * the eBay wordmark was four letters to a screen reader.
 *
 * The imported listing's chip now says "eBay" in words, in the app's own
 * pill: the wordmark it drew in eBay's four brand colours is eBay's
 * trademark, which the app has no licence to draw (store review, SR-11).
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ConfidenceBadge, ConfidenceChip, FormatBadge, OriginBadge, PriceBadge, StatusBadge, TagPill,
} from "./badges";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root;
let host;

function mount(element) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => { root.render(element); });
  return host;
}

beforeEach(() => { document.body.innerHTML = ""; });
afterEach(() => {
  if (root) act(() => { root.unmount(); });
  root = null;
});

const bubble = () => document.body.querySelector("[data-info-tip]");
const describedBy = (el) => (el.getAttribute("aria-describedby") || "").split(" ")
  .filter(Boolean).map((id) => document.getElementById(id)?.textContent || "").join(" ");
const press = (el) => act(() => { el.click(); });

/** A chip that explains itself: a button named by its own words, described by
 *  the explanation, finger-sized, and opening the explanation on a press. */
function expectExplains(button, { name, says }) {
  expect(button?.tagName).toBe("BUTTON");
  expect(button.getAttribute("type")).toBe("button");
  expect(button.hasAttribute("aria-label")).toBe(false);
  expect(button.textContent).toContain(name);
  expect(describedBy(button)).toContain(says);
  expect(button.className).toContain("hit-48");
  expect(bubble()).toBeNull();
  press(button);
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(bubble().textContent).toContain(says);
  press(button);
  expect(bubble()).toBeNull();
}

describe("status chips", () => {
  it("say the status in words, at the scale's chip size (14px on a phone)", () => {
    const words = {
      published: "Live on eBay", draft: "Draft", dry_run: "Dry run", unlisted: "Unlisted find",
      ended: "Ended", sold: "Sold",
    };
    for (const [status, label] of Object.entries(words)) {
      mount(<StatusBadge status={status} />);
      const chip = host.firstElementChild;
      expect(chip.textContent).toBe(label);
      expect(chip.className).toContain("text-xs");
      act(() => { root.unmount(); });
      root = null;
    }
  });

  it("print a status they do not know rather than a colour with nothing in it", () => {
    mount(<StatusBadge status="relisting" />);
    expect(host.textContent).toBe("relisting");
  });
});

describe("the editor's AI confidence badge", () => {
  it("draws nothing for a level the AI never gave, instead of claiming medium", () => {
    for (const level of [undefined, "", "unknown", "MEDIUM"]) {
      mount(<ConfidenceBadge level={level} />);
      expect(host.innerHTML, String(level)).toBe("");
      act(() => { root.unmount(); });
      root = null;
    }
  });

  it("opens what the level asks of the seller on a press", () => {
    mount(<ConfidenceBadge level="low" />);
    expectExplains(host.querySelector("button"), {
      name: "AI confidence: low",
      says: "check the title, brand and price before publishing",
    });
  });
});

describe("the card's AI chip", () => {
  it("keeps its tooltip where it sits inside a card, and is not a button there", () => {
    mount(<ConfidenceChip level="medium" />);
    expect(host.querySelector("button")).toBeNull();
    expect(host.firstElementChild.title).toMatch(/^AI confidence: medium — /);
  });

  it("opens the same words on a press with explain", () => {
    mount(<ConfidenceChip level="medium" explain />);
    expectExplains(host.querySelector("button"), {
      name: "AI: medium", says: "give the title, brand and price a glance",
    });
  });
});

describe("the origin chip", () => {
  it("opens the rules for an eBay import on a press with explain", () => {
    mount(<OriginBadge item={{ id: "ebay-123" }} explain />);
    expectExplains(host.querySelector("button"), {
      name: "eBay", says: "the format (auction vs Buy It Now) can't be changed",
    });
  });

  it("names eBay once, as one word, not as four letters", () => {
    mount(<OriginBadge item={{ id: "ebay-123" }} />);
    const pill = host.firstElementChild.firstElementChild;
    expect(pill.childNodes).toHaveLength(1);
    expect(pill.firstChild.nodeType).toBe(Node.TEXT_NODE);
    expect(pill.textContent).toBe("eBay");
  });

  it("says eBay in the app's own pill, not in eBay's wordmark or its colours", () => {
    mount(
      <>
        <OriginBadge item={{ id: "ebay-123" }} explain />
        <OriginBadge item={{ id: "ebay-123" }} />
      </>,
    );
    const chips = host.querySelectorAll("button, span[title]");
    expect(chips).toHaveLength(2);
    for (const chip of chips) {
      expect(chip.textContent).toBe("eBay");
      expect(chip.querySelectorAll("[style]")).toHaveLength(0);
      expect(chip.querySelector('[role="img"]')).toBeNull();
      expect(chip.querySelector(".italic")).toBeNull();
      // The pill's own type and ink, like every other chip's.
      const pill = chip.querySelector(".rounded-full");
      expect(pill.className).toContain("font-display");
      expect(pill.className).toContain("text-ink-secondary");
    }
  });

  it("is unchanged without explain, so a card's corner styling still reaches its pill", () => {
    mount(<OriginBadge item={{ id: "local-1" }} className="[&>span]:shadow-card" />);
    const outer = host.firstElementChild;
    expect(outer.title).toMatch(/^Created with Thryft Shop/);
    expect(outer.className).toContain("[&>span]:shadow-card");
    expect(outer.firstElementChild.textContent).toBe("Thryft");
  });
});

describe("the format chip", () => {
  const auction = { listing_format: "AUCTION", auction_start_price: 5, auction_duration: "DAYS_7" };

  it("opens the opening bid and the length on a press with explain", () => {
    mount(<FormatBadge listing={auction} explain />);
    expectExplains(host.querySelector("button"), {
      name: "Auction", says: "bidding starts at $5.00 and runs 7 days",
    });
  });

  it("keeps its tooltip without explain", () => {
    mount(<FormatBadge listing={auction} />);
    expect(host.querySelector("button")).toBeNull();
    expect(host.firstElementChild.title).toContain("bidding starts at $5.00");
  });
});

describe("price and plain chips", () => {
  it("print the prefix at full strength, told apart by size and capitals instead", () => {
    mount(<PriceBadge value={0.99} prefix="Bid" />);
    const prefix = [...host.querySelectorAll("span span")].find((s) => s.textContent === "Bid");
    expect(prefix.className).not.toMatch(/(^|\s)opacity-/);
    expect(prefix.className).toContain("uppercase");
  });

  it("become a button named by their own words when given a detail", () => {
    mount(<TagPill tone="green" detail="eBay's own copy is the one buyers see.">Live on eBay</TagPill>);
    expectExplains(host.querySelector("button"), {
      name: "Live on eBay", says: "eBay's own copy is the one buyers see.",
    });
  });

  it("stay plain labels without one", () => {
    mount(<><TagPill>Draft</TagPill><PriceBadge value={12} /></>);
    expect(host.querySelector("button")).toBeNull();
  });
});
