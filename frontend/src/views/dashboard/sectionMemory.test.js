/* Which of Home's folded sections a seller keeps open is theirs, and small.
 *
 * It is kept under the account's own key (the `thryft-u:<id>:` shape
 * lib/localPrefs uses for what belongs to a seller rather than the device),
 * never for a signed-out visitor, and only as booleans for the sections Home
 * has -- so nothing another build or another hand left under the key is
 * read back as a choice.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { readOpenSections, rememberSection, sectionsKey } from "./sectionMemory";

beforeEach(() => { localStorage.clear(); });

describe("the folded sections a seller keeps open", () => {
  it("is kept per account", () => {
    rememberSection(7, "suggestions", true);
    expect(sectionsKey(7)).toBe("thryft-u:7:home-sections");
    expect(readOpenSections(7)).toEqual({ suggestions: true });
    expect(readOpenSections(8)).toEqual({});
  });

  it("keeps nothing for a signed-out visitor", () => {
    expect(rememberSection(null, "insights", true)).toEqual({});
    expect(localStorage.length).toBe(0);
    expect(readOpenSections(null)).toEqual({});
  });

  it("keeps only Home's own sections, as booleans", () => {
    rememberSection(7, "everything", true);
    expect(localStorage.getItem("thryft-u:7:home-sections")).toBeNull();
    localStorage.setItem("thryft-u:7:home-sections",
      JSON.stringify({ insights: "yes", suggestions: true, extra: true }));
    expect(readOpenSections(7)).toEqual({ suggestions: true });
  });

  it("reads a damaged value as nothing open", () => {
    localStorage.setItem("thryft-u:7:home-sections", "{not json");
    expect(readOpenSections(7)).toEqual({});
  });
});
