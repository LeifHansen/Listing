/* The Compliance tab says when an erasure is late, not only that it exists.
 *
 * Erasures are promises already made to a person. The tab listed what was
 * owed and how many, with no age on anything, so twelve rows read the same
 * whether the oldest was asked for an hour ago or a month ago. The server
 * now sends `overdue` (how many have waited past the configured hours, and
 * the oldest request), and the tab leads with it when it is not zero.
 *
 * Rendered with react-dom + act, like the other admin tests; the repo has
 * no testing-library dependency.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminCompliance } from "@/views/admin/AdminCompliance";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const read = vi.hoisted(() => ({ data: null }));
const toasts = vi.hoisted(() => []);
const api = vi.hoisted(() => ({ answer: null }));

vi.mock("@/views/admin/useAdminRead", () => ({
  useAdminRead: () => ({ kind: "ready", data: read.data, reload: () => {} }),
}));
vi.mock("@/components/ui/Toaster", () => ({
  useToast: () => ({ toast: (msg) => toasts.push(msg) }),
}));
vi.mock("@/lib/api", () => ({
  postJson: async () => api.answer,
}));

const queues = (overdue) => ({
  deletion_backlog: 1,
  media_purge_backlog: 2,
  overdue,
  deletion_notices: [{
    notification_id: "n-1", state: "failed", attempts: 3,
    last_error: "db unavailable", received_at: "2026-11-01T09:00:00+00:00",
    next_attempt_at: "2026-12-01T10:00:00+00:00",
  }],
  media_purges: [{
    listing_id: "sess-1", user_id: "u", attempts: 0, last_error: "",
    requested_at: "2026-11-30T09:00:00+00:00", next_attempt_at: null,
  }],
});

let root;
let host;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  toasts.length = 0;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function render(overdue) {
  read.data = queues(overdue);
  act(() => root.render(<AdminCompliance />));
  return host.textContent;
}

describe("the Compliance tab", () => {
  it("leads with the erasures that are overdue", () => {
    const text = render({
      media_purges: 2, deletion_notices: 1, hours: 24,
      oldest_requested_at: "2026-11-01T09:00:00+00:00",
    });
    expect(text).toContain("3 erasures overdue");
    expect(text).toContain("1 eBay notice and 2 photo purges");
    expect(text).toContain("the oldest was asked for");
    expect(text).toContain("more than 24 hours");
  });

  it("says nothing about lateness when nothing is late", () => {
    const text = render({
      media_purges: 0, deletion_notices: 0, hours: 24,
      oldest_requested_at: null,
    });
    expect(text).not.toContain("overdue");
  });

  it("still renders an answer from a server that sends no alarm", () => {
    // An older server, mid-deploy: no `overdue` key at all.
    const text = render(undefined);
    expect(text).toContain("eBay deletion notices");
    expect(text).not.toContain("overdue");
  });

  it("shows when a failed row is next tried", () => {
    const text = render({ media_purges: 0, deletion_notices: 0, hours: 24 });
    expect(text).toContain("next try");
  });

  it("says so when a pass was already running", async () => {
    render({ media_purges: 0, deletion_notices: 0, hours: 24 });
    api.answer = {
      ok: true, refunds_settled: 0,
      deletions: { media: 0, notices: 0, already_running: true },
    };
    const button = [...host.querySelectorAll("button")]
      .find((b) => b.textContent.includes("Run the queues now"));
    await act(async () => { button.click(); });
    expect(toasts.join(" ")).toContain("already running");
  });
});
