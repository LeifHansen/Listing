import { useLayoutEffect, useRef, useState } from "react";
import { AlertCircle, CircleHelp, SendHorizontal } from "lucide-react";
import { cn } from "@/lib/utils";
import { useActionBar } from "@/lib/viewport";
import { Button } from "@/components/ui/Button";
import { returnSends } from "@/views/messages/phoneShell";

const same = (a, b) => (a || "").trim() === (b || "").trim();

// The box grows with the reply, up to six lines or two fifths of what is
// left of the screen (the keyboard takes the rest), whichever is less; past
// that it scrolls inside itself. Never less than two lines' worth of room.
function grow(el) {
  if (!el) return;
  el.style.height = "auto";
  const cs = window.getComputedStyle(el);
  const px = (v) => parseFloat(v) || 0;
  const line = px(cs.lineHeight) || px(cs.fontSize) * 1.5 || 24;
  const frame = px(cs.paddingTop) + px(cs.paddingBottom)
    + px(cs.borderTopWidth) + px(cs.borderBottomWidth);
  const screen = window.visualViewport?.height || window.innerHeight || 600;
  const cap = Math.max(line * 2 + frame, Math.min(line * 6 + frame, screen * 0.4));
  const want = el.scrollHeight + px(cs.borderTopWidth) + px(cs.borderBottomWidth);
  el.style.height = `${Math.min(want, cap)}px`;
  el.style.overflowY = want > cap ? "auto" : "hidden";
}

// Composer — the reply box.
//
// Return: on a phone it starts a new line and the Send button sends. A
// phone's keyboard has no Shift+Return, so Return is the only way to break
// a line there, and when it sent instead, a thumb on the wrong key sent
// half a reply to a buyer. With a mouse and a real keyboard, Enter sends
// and Shift+Enter breaks the line, as it always has. Ctrl/Cmd+Enter sends
// on either.
//
// Nothing is shown as sent until the server has it. The reply stays in the
// box until then; the thread shows it as "Sending…". If it fails it is still
// in the box, the line above the box says so, and Try again sends it again.
// If the server could not say either way (`unconfirmed`, from the store),
// sending again might send it twice, so the line says to look first.
//
// `pinned` is the phone's version: fixed to the bottom of the screen above
// the keyboard (the `keyboard:` variant and the edge variables, never a
// measured height), registered as the screen's action bar so the
// conversation scrolls clear of it.
export function Composer({
  to, disabled, disabledNote, onSend, onReload, lastOwn, pinned = false,
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [said, setSaid] = useState("");
  const boxRef = useRef(null);
  const barRef = useRef(null);
  useActionBar(barRef, pinned);

  // Every change to the text -- typed, sent and cleared, put back -- sizes
  // the box again.
  useLayoutEffect(() => { grow(boxRef.current); }, [text]);

  const send = async (body, typed) => {
    if (!body || sending || disabled) return;
    setSending(true);
    setSaid("");
    let ok;
    try {
      ok = !!(await onSend(body));
    } catch {
      // The store reports a failure by returning false; a throw is one too.
      ok = false;
    }
    setSending(false);
    if (ok) {
      // Take out what went; keep anything typed while it was going.
      setText((cur) => {
        if (cur === typed || same(cur, body)) return "";
        if (typed && cur.startsWith(typed)) return cur.slice(typed.length).replace(/^\s+/, "");
        return cur;
      });
      setSaid("Reply sent.");
    }
  };

  const submit = (e) => {
    e?.preventDefault?.();
    send(text.trim(), text);
  };

  // What became of the seller's last reply, from the thread itself.
  const failed = !!lastOwn?.failed && !sending;
  const unconfirmed = failed && !!lastOwn.unconfirmed;
  const retryText = text.trim() || (lastOwn?.text || "").trim();
  // The reply that could not be confirmed turned out to have arrived: what
  // is in the box is already in the conversation.
  const alreadySent = !failed && !sending && !!lastOwn && !lastOwn.pending
    && !!text.trim() && same(lastOwn.text, text);
  const name = to || "the buyer";

  const shell = (children) => (
    <div data-composer className={cn(
      "shrink-0 border-t border-line",
      pinned
        ? cn(
          "fixed inset-x-0 z-30 bg-bg/95 backdrop-blur",
          // Above the home indicator, or above the keyboard when it is up:
          // overlaid (iOS), the keyboard's height is --keyboard-inset;
          // resized (Android), the page already ends at the keyboard.
          "bottom-[calc(var(--bottom-chrome)_-_var(--safe-bottom))] pb-safe-bottom",
          "keyboard:bottom-[var(--keyboard-inset)] keyboard:pb-0",
        )
        : "bg-card",
    )}>
      <div ref={barRef} className={cn("relative py-2.5", pinned ? "page-gutter" : "px-3")}>
        {children}
      </div>
    </div>
  );

  if (disabled) {
    return shell(
      <p className="py-1 text-14 text-ink-secondary text-center">
        {disabledNote || "You can't reply to this conversation right now."}
      </p>,
    );
  }

  return shell(
    <>
      <p role="status" className="sr-only">{said}</p>
      {failed && !unconfirmed && (
        <div role="alert" className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
          <p className="flex flex-1 min-w-[12rem] items-start gap-2 text-14 font-semibold text-error-ink">
            <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
            {text.trim()
              ? "Not sent. Your reply is still in the box."
              : "Your last reply wasn't sent."}
          </p>
          <Button variant="secondary" size="sm" onClick={() => send(retryText, text)}>
            Try again
          </Button>
        </div>
      )}
      {unconfirmed && (
        <div role="alert" className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
          <p className="flex flex-1 min-w-[12rem] items-start gap-2 text-14 font-semibold text-warning-ink">
            <CircleHelp className="mt-0.5 size-4 shrink-0" aria-hidden />
            We couldn't confirm your reply reached {name}. Check the conversation
            before you send it again.
          </p>
          <Button variant="secondary" size="sm" onClick={onReload}>
            Check again
          </Button>
        </div>
      )}
      {alreadySent && (
        <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
          <p className="flex-1 min-w-[12rem] text-14 text-ink-secondary">
            This reply is already in the conversation.
          </p>
          <Button variant="ghost" size="sm" onClick={() => setText("")}>
            Clear the box
          </Button>
        </div>
      )}
      <form onSubmit={submit} className="flex items-end gap-2">
        <label className="sr-only" htmlFor="composer">Reply to {name}</label>
        <textarea
          id="composer"
          ref={boxRef}
          rows={1}
          value={text}
          placeholder="Write a reply"
          enterKeyHint="enter"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.nativeEvent?.isComposing || e.keyCode === 229) return;
            const sends = e.metaKey || e.ctrlKey
              || (!e.shiftKey && !e.altKey && returnSends());
            if (!sends) return;
            e.preventDefault();
            submit();
          }}
          className={cn(
            "flex-1 min-w-0 min-h-12 resize-none px-4 py-3 text-16 leading-normal",
            "bg-card text-ink border border-line-control rounded-[22px]",
            "placeholder:text-ink-secondary",
            "focus:border-blue focus:outline-none focus:ring-2 focus:ring-blue/25",
          )}
        />
        <Button type="submit" variant="primary" size="md" loading={sending}
          disabled={!text.trim()}
          className="relative shrink-0 px-4 text-15 bigtext:px-3">
          {!sending && <SendHorizontal aria-hidden />}
          <span className="bigtext:sr-only">Send</span>
        </Button>
      </form>
    </>,
  );
}
