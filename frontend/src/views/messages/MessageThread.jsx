import { useEffect, useLayoutEffect, useRef } from "react";
import { AlertCircle, ChevronLeft, CircleHelp, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/Button";

function dayLabel(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const d = new Date(t);
  const today = new Date();
  const sameDay = (a, b) => a.toDateString() === b.toDateString();
  if (sameDay(d, today)) return "Today";
  const yest = new Date(today);
  yest.setDate(today.getDate() - 1);
  if (sameDay(d, yest)) return "Yesterday";
  return d.toLocaleDateString(undefined,
    { month: "short", day: "numeric", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}

function clockTime(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t)
    ? new Date(t).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : "";
}

const same = (a, b) => (a || "").trim() === (b || "").trim();

/** The messages to draw. A reply that failed and was then sent again (Try
 *  again, or typed out again) is one reply, not a failure followed by a
 *  copy: the failed bubble goes once a later one of the seller's says the
 *  same thing, whatever became of that one. */
export function visibleMessages(msgs) {
  return (msgs || []).filter((m, i) => !(m.failed
    && msgs.some((n, j) => j > i && n.from_me && same(n.text, m.text))));
}

// Where the end of the conversation is: the page itself when the
// conversation is a screen of its own (a phone), the thread's own box when
// it sits beside the list (a desktop).
function scrollerOf(flow, box) {
  return flow ? (document.scrollingElement || document.documentElement) : box;
}
function distanceFromEnd(flow, box) {
  const el = scrollerOf(flow, box);
  if (!el) return 0;
  return el.scrollHeight - el.scrollTop - (flow ? window.innerHeight : el.clientHeight);
}
// To the end now, and again once the frame has settled: the reply box
// measures itself (useActionBar) after this runs, and the page's bottom
// padding grows by its height.
function settle(flow, box) {
  const go = () => {
    const el = scrollerOf(flow, box);
    if (el) el.scrollTop = el.scrollHeight;
  };
  go();
  (window.requestAnimationFrame || ((f) => setTimeout(f, 16)))(go);
}

// MessageThread — the conversation itself: who it is with, what it is about,
// and the messages, with day dividers and the clock at the end of each run
// from one person, the way a phone shows them.
//
// `flow` is the phone's version: the header is the flow's own (`flow-header`,
// with Back), the messages are the page and the page scrolls; there is no
// box inside a box. Nothing the seller sent is drawn as sent until the
// server has it: a reply on its way says so, and one that failed says that,
// in words, not just in a colour.
export function MessageThread({
  conversation, thread, flow = false, showSource = false, onBack, onRetry, onOpenListing,
}) {
  const scrollRef = useRef(null);
  const listRef = useRef(null);
  const headingRef = useRef(null);
  const newsRef = useRef(null);
  const stuck = useRef(true);
  const jumped = useRef({ id: null, count: 0 });
  const heard = useRef({ id: null, key: "", ready: false });

  const msgs = thread?.messages || [];
  const count = msgs.length;
  const id = conversation?.id || null;
  const name = conversation?.counterparty || "Unknown buyer";
  const lastFromMe = !!msgs[count - 1]?.from_me;

  // New content: to the newest message when the conversation has just
  // opened, when the seller has just sent something, or when they were
  // already at the end -- never yanking someone reading back through
  // history away from where they are.
  useLayoutEffect(() => {
    if (!id || !count) return;
    const before = jumped.current;
    jumped.current = { id, count };
    if (before.id === id && before.count === count) return;
    const first = before.id !== id || before.count === 0;
    if (first || lastFromMe || stuck.current) {
      stuck.current = true;
      settle(flow, scrollRef.current);
    }
  }, [id, count, lastFromMe, flow]);

  // Whether the reader is at the end, kept current as they scroll.
  useEffect(() => {
    const target = flow ? window : scrollRef.current;
    if (!target) return undefined;
    const onScroll = () => { stuck.current = distanceFromEnd(flow, scrollRef.current) < 80; };
    target.addEventListener("scroll", onScroll, { passive: true });
    return () => target.removeEventListener("scroll", onScroll);
  }, [flow, id]);

  // The end moves under the reader without a new message: "Sending…" turns
  // into "Not sent", the reply box grows a line or a line about a failure,
  // and on a phone the keyboard comes up -- that one arrives as the edge
  // variables on <html> (lib/viewport.js). A reader who was at the end stays
  // at the end.
  useEffect(() => {
    const box = scrollRef.current;
    const again = () => { if (stuck.current) settle(flow, box); };
    const stop = [];
    if (typeof ResizeObserver === "function") {
      const sizes = new ResizeObserver(again);
      if (listRef.current) sizes.observe(listRef.current);
      if (!flow && box) sizes.observe(box);
      stop.push(() => sizes.disconnect());
    }
    if (flow && typeof MutationObserver === "function") {
      const edges = new MutationObserver(again);
      edges.observe(document.documentElement,
        { attributes: true, attributeFilter: ["style", "data-keyboard"] });
      stop.push(() => edges.disconnect());
    }
    return () => stop.forEach((f) => f());
  }, [flow, id]);

  // A conversation opened as a screen of its own takes the focus to its
  // name, so a screen reader starts where the eye does.
  useEffect(() => {
    if (flow && id) headingRef.current?.focus?.({ preventScroll: true });
  }, [flow, id]);

  // A buyer's new message, said politely -- once the conversation has loaded
  // (the ones already there when it opens are not news).
  let lastIn = null;
  for (let i = count - 1; i >= 0; i -= 1) {
    if (!msgs[i].from_me) { lastIn = msgs[i]; break; }
  }
  const lastInKey = lastIn ? String(lastIn.id || `${lastIn.sent_at}|${lastIn.text}`) : "";
  const lastInSay = lastIn ? `New message from ${lastIn.author || name}: ${lastIn.text}` : "";
  const ready = count > 0 || (!!thread && !thread.loading);
  useEffect(() => {
    const before = heard.current;
    heard.current = { id, key: lastInKey, ready };
    if (before.id === id && before.ready && lastInKey && lastInKey !== before.key
        && newsRef.current) {
      newsRef.current.textContent = lastInSay;
    }
  }, [id, lastInKey, lastInSay, ready]);

  if (!conversation) {
    return (
      <div className="grid place-items-center h-full p-8 text-center">
        <p className="text-15 text-ink-secondary">
          Pick a conversation to read it.
        </p>
      </div>
    );
  }

  // Day dividers and run-ends are decided in one pass BEFORE render: deriving
  // them inside the map would mean carrying state across a render callback,
  // which the compiler rightly refuses.
  const shown = visibleMessages(msgs);
  const rows = shown.map((m, i) => {
    const day = dayLabel(m.sent_at);
    const prevDay = i > 0 ? dayLabel(shown[i - 1].sent_at) : "";
    const next = shown[i + 1];
    return {
      m,
      showDay: !!day && day !== prevDay,
      day,
      // Last of a run from the same speaker — where the clock goes.
      endsRun: !next || next.from_me !== m.from_me,
    };
  });

  const where = showSource ? conversation.marketplace_label : "";
  const about = [where, conversation.title].filter(Boolean).join(" · ");
  const loading = !!thread?.loading;
  const error = thread?.error || "";

  return (
    <div className={cn(!flow && "flex flex-col h-full min-h-0")}>
      <header className={cn(
        "flow-header flex items-center gap-2",
        "desk:px-4 desk:py-3 desk:border-b desk:border-line desk:shrink-0",
      )}>
        <Button variant="ghost" size="icon" onClick={onBack}
          className="desk:hidden -ml-2 shrink-0" aria-label="Back to conversations">
          <ChevronLeft aria-hidden />
        </Button>
        <div className="min-w-0 flex-1">
          <h2 ref={headingRef} tabIndex={-1}
            className="font-bold text-17 text-ink truncate outline-none">
            {name}
          </h2>
          {about && (onOpenListing && conversation.title ? (
            <button
              type="button"
              onClick={onOpenListing}
              aria-label={`Open the listing: ${conversation.title}`}
              className="hit-48 block max-w-full text-left text-14 text-blue-ink cursor-pointer hover:underline"
            >
              <span className="block truncate">{about}</span>
            </button>
          ) : (
            <p className="truncate text-14 text-ink-secondary">{about}</p>
          ))}
        </div>
      </header>

      <div ref={scrollRef} className={cn(
        "relative",
        flow ? "pt-3" : "flex-1 min-h-0 overflow-y-auto px-4 py-3",
      )}>
        <p ref={newsRef} role="status" aria-live="polite" className="sr-only" />

        {loading && !count && (
          <p className="text-center text-15 text-ink-secondary py-8">Loading the conversation…</p>
        )}
        {error && !count && (
          <div role="alert" className="py-8 text-center">
            <p className="text-15 text-error-ink">
              This conversation didn't load. {error}
            </p>
            <Button variant="secondary" size="md" className="mt-3" onClick={onRetry}>
              Try again
            </Button>
          </div>
        )}
        {error && count > 0 && (
          <div role="alert"
            className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-card bg-warning-soft px-4 py-2">
            <p className="flex-1 min-w-[12rem] text-14 text-ink">
              Couldn't check for newer messages.
            </p>
            <Button variant="secondary" size="sm" onClick={onRetry}>Try again</Button>
          </div>
        )}
        {!loading && !error && !count && (
          <p className="text-center text-15 text-ink-secondary py-8">
            No messages in this conversation yet.
          </p>
        )}

        <ol ref={listRef} aria-label={`Messages with ${name}`} className="flex flex-col gap-1">
          {rows.map(({ m, showDay, day, endsRun }, i) => (
            // Positioned, so the "You:" read out before each bubble stays
            // inside it: a hidden label with nothing positioned around it
            // is measured against the page, and these made the page longer
            // than the conversation.
            <li key={m.id || i} className="relative flex flex-col">
              {showDay && (
                <p className="self-center py-2 text-13 font-semibold text-ink-secondary">
                  {day}
                </p>
              )}
              <div className={cn("flex flex-col", m.from_me ? "items-end" : "items-start")}>
                {/* Direction must survive without colour. */}
                <span className="sr-only">
                  {m.from_me ? "You:" : `${m.author || name}:`}
                </span>
                <div className={cn(
                  "max-w-[85%] desk:max-w-[75%] px-4 py-2.5 text-16 whitespace-pre-wrap break-words",
                  "rounded-[18px]",
                  m.from_me
                    ? "bg-blue text-on-accent rounded-br-[6px]"
                    : "bg-bg-sunken text-ink rounded-bl-[6px]",
                  m.pending && "opacity-70",
                  m.failed && !m.unconfirmed && "bg-error-soft text-error-ink",
                  m.failed && m.unconfirmed && "bg-warning-soft text-ink",
                )}>
                  {m.text}
                </div>
                {m.pending && (
                  <span className="mt-1 inline-flex items-center gap-1.5 text-13 text-ink-secondary">
                    <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
                    Sending…
                  </span>
                )}
                {m.failed && m.unconfirmed && (
                  <span className="mt-1 inline-flex items-center gap-1.5 text-13 font-semibold text-warning-ink">
                    <CircleHelp className="size-4" aria-hidden />
                    Not confirmed: it may have reached {name}
                  </span>
                )}
                {m.failed && !m.unconfirmed && (
                  <span className="mt-1 inline-flex items-center gap-1.5 text-13 font-semibold text-error-ink">
                    <AlertCircle className="size-4" aria-hidden />
                    Not sent
                  </span>
                )}
                {endsRun && !m.pending && !m.failed && m.sent_at && (
                  <time dateTime={m.sent_at} className="mt-1 mb-1 text-13 text-ink-secondary">
                    {clockTime(m.sent_at)}
                  </time>
                )}
              </div>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}
