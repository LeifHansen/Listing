/* The reset link's token leaves the address bar at startup and is held only
 * in memory (lib/resetLink). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureResetLink, forgetResetLink, resetLinkToken } from "./resetLink";

const TOKEN = "a".repeat(43);

function fakeWindow(search, hash) {
  const replaced = [];
  return {
    replaced,
    location: { pathname: "/", search, hash },
    history: { state: { screen: 1 }, replaceState: vi.fn((state, _t, url) => replaced.push({ state, url })) },
  };
}

afterEach(() => forgetResetLink());

describe("the reset link", () => {
  it("is taken out of the address and its token held", () => {
    const win = fakeWindow("?reset=1", `#token=${TOKEN}`);
    captureResetLink(win);
    expect(resetLinkToken()).toBe(TOKEN);
    // The token is gone from the address; the history entry's state is kept.
    expect(win.replaced).toEqual([{ state: { screen: 1 }, url: "/" }]);
  });

  it("keeps the rest of the address", () => {
    const win = fakeWindow("?reset=1&utm=mail", `#token=${TOKEN}`);
    captureResetLink(win);
    expect(win.replaced[0].url).toBe("/?utm=mail");
  });

  it("still opens, empty, for a link that lost its token on the way", () => {
    captureResetLink(fakeWindow("?reset=1", ""));
    expect(resetLinkToken()).toBe("");
  });

  it("is nothing on an ordinary visit, and touches nothing", () => {
    const win = fakeWindow("?login=1", `#token=${TOKEN}`);
    captureResetLink(win);
    expect(resetLinkToken()).toBeNull();
    expect(win.history.replaceState).not.toHaveBeenCalled();
  });

  it("is let go of once used or closed", () => {
    captureResetLink(fakeWindow("?reset=1", `#token=${TOKEN}`));
    forgetResetLink();
    expect(resetLinkToken()).toBeNull();
  });
});
