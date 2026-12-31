import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { useApp } from "@/store";
import { useImmersive } from "@/lib/viewport";
import { useBackButton } from "@/lib/back";
import { Button } from "@/components/ui/Button";
import { StateIllustration } from "@/components/ui/illustrations";
import { ConversationRow, inboxEmptyCopy } from "@/components/MessagesInbox";
import { SourceTabs } from "@/views/messages/SourceTabs";
import { MessageThread } from "@/views/messages/MessageThread";
import { Composer } from "@/views/messages/Composer";
import { isPhoneShell, usePhoneShell } from "@/views/messages/phoneShell";

// MessagesView — buyer messages. Buyer messages only; the app's own alerts
// stay in the bell, where a seller can triage them separately.
//
// On a desktop the conversations and the open thread sit side by side in one
// card. On a phone they are two levels, the way every messaging app on a
// phone works: the list, and a conversation as a full-screen flow of its own
// -- the tab bar and the app bar step aside (useImmersive), the conversation
// has its own header with the way back, the messages are the page, and the
// reply box is pinned to the bottom of the screen, above the keyboard when
// it is up. Back (the header's, the browser's, Android's) returns to the
// list, where the seller left it.
//
// It used to be the desktop card squeezed onto a phone, with a height worked
// out by hand (100dvh minus a guess at the chrome) that was wrong on every
// phone: the page scrolled past the card into blank space, the reply box
// went with it, and Back from a conversation left Messages altogether.
export function MessagesView() {
  const {
    user, ebay, messages, threads, activeConversationId, openConversation,
    sendMessage, messageSource, setMessageSource, openAuth, openListing,
    openSettings, loadMessages,
  } = useApp();
  const phone = usePhoneShell();
  const on = !!(user && ebay?.messaging_enabled);
  const flow = on && phone && !!activeConversationId;
  useImmersive(flow);

  // Back from a conversation is the list. Above the screens' own back (0)
  // and level with the editor's: a conversation is a flow inside Messages.
  // On a desktop the list is beside it, and Back means the screen before.
  useBackButton(() => {
    if (!on || !activeConversationId || !isPhoneShell()) return false;
    openConversation(null);
    return true;
  }, 10);

  // The list keeps its place. Opening a conversation scrolls the page to its
  // newest message, so where the list was is remembered on the way in and
  // given back -- with the focus on the row the seller came from -- on the
  // way out.
  const left = useRef({ scroll: 0, id: null });
  const open = (id) => {
    if (isPhoneShell()) left.current = { scroll: window.scrollY || 0, id };
    openConversation(id);
  };
  const wasFlow = useRef(flow);
  useLayoutEffect(() => {
    const back = wasFlow.current && !flow;
    wasFlow.current = flow;
    if (!back) return;
    const page = document.scrollingElement || document.documentElement;
    if (page) page.scrollTop = left.current.scroll;
    const row = [...document.querySelectorAll("[data-conversation]")]
      .find((el) => el.dataset.conversation === left.current.id);
    row?.focus?.({ preventScroll: true });
  }, [flow]);

  const unreadBySource = useMemo(() => {
    const out = {};
    for (const s of messages.sources || []) out[s.key] = s.unread || 0;
    return out;
  }, [messages.sources]);

  const shown = useMemo(() => (
    messageSource
      ? messages.conversations.filter((c) => c.marketplace === messageSource)
      : messages.conversations
  ), [messages.conversations, messageSource]);

  const live = (messages.sources || []).filter((s) => s.available);
  const multi = live.length > 1;
  const active = shown.find((c) => c.id === activeConversationId)
    || messages.conversations.find((c) => c.id === activeConversationId);
  const thread = threads[activeConversationId];
  // Prefer the thread's own copy: it's the freshest, and it survives the
  // conversation dropping out of the filtered list.
  const header = thread?.conversation || active;

  // A buyer who writes while the conversation is open. The inbox is polled
  // (store.jsx), the open thread is not; when the poll says the conversation
  // moved on past the newest message on screen, read it again -- once per
  // move, so a server whose clock disagrees cannot loop.
  const newestOnScreen = useMemo(() => {
    let t = 0;
    for (const m of thread?.messages || []) {
      const at = Date.parse(m.sent_at);
      if (Number.isFinite(at) && at > t) t = at;
    }
    return t;
  }, [thread?.messages]);
  const movedAt = Date.parse(active?.last_at || "");
  const reread = useRef("");
  useEffect(() => {
    if (!on || !activeConversationId || thread?.loading || !newestOnScreen) return;
    if (!Number.isFinite(movedAt) || movedAt <= newestOnScreen + 1000) return;
    const key = `${activeConversationId}@${movedAt}`;
    if (reread.current === key) return;
    reread.current = key;
    openConversation(activeConversationId);
  }, [on, activeConversationId, thread?.loading, newestOnScreen, movedAt, openConversation]);

  if (!user) {
    return (
      <Lonely
        title="Messages"
        body="Log in to read and answer the messages buyers send you."
        action={<Button variant="primary" size="md" onClick={() => openAuth()}>Log in</Button>}
      />
    );
  }

  if (!ebay?.messaging_enabled) {
    return (
      <Lonely
        title="Messages"
        body="Messages from buyers can't be read in the app yet. You can read and answer them on eBay."
      />
    );
  }

  const lastOwn = [...(thread?.messages || [])].reverse().find((m) => m.from_me);

  return (
    <div className="flex flex-col gap-3">
      {phone && !multi ? (
        <h1 className="sr-only">Messages</h1>
      ) : (
        <div className={cn("flex items-center gap-3 flex-wrap", flow && "hidden")}>
          <h1 className="font-display font-bold text-2xl text-ink max-desk:sr-only">Messages</h1>
          <div className="desk:ml-auto">
            <SourceTabs
              sources={messages.sources}
              value={messageSource}
              onChange={setMessageSource}
              unreadBySource={unreadBySource}
            />
          </div>
        </div>
      )}

      <div className={cn(
        "desk:grid desk:grid-cols-[20rem_1fr] desk:h-[calc(100dvh-14rem)] desk:min-h-[24rem]",
        "desk:bg-card desk:border desk:border-line desk:rounded-card desk:shadow-card desk:overflow-hidden",
      )}>
        {/* The conversations. On a phone, the whole screen until one opens. */}
        <section
          aria-label="Conversations"
          className={cn(
            "relative bg-card border border-line rounded-card shadow-card overflow-hidden",
            "desk:border-0 desk:border-r desk:rounded-none desk:shadow-none desk:overflow-y-auto desk:h-full",
            flow && "hidden",
          )}
        >
          {shown.length === 0 ? (
            <InboxEmpty
              messages={messages}
              filtered={!!messageSource && messages.conversations.length > 0}
              sourceLabel={live.find((s) => s.key === messageSource)?.label}
              sourceLabels={live.map((s) => s.label)}
              onConnect={() => openSettings("ebay-account")}
              onRetry={() => loadMessages?.()}
              onShowAll={() => setMessageSource("")}
            />
          ) : (
            <ul className="divide-y divide-line">
              {shown.map((c) => (
                <li key={c.id}>
                  <ConversationRow
                    conversation={c}
                    active={!phone && c.id === activeConversationId}
                    showSource={multi}
                    onClick={() => open(c.id)}
                  />
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* The conversation. On a phone, a screen of its own. */}
        <section
          aria-label={header ? `Conversation with ${header.counterparty || "a buyer"}` : "Conversation"}
          className={cn(
            "relative desk:flex desk:flex-col desk:h-full desk:min-h-0",
            !flow && "max-desk:hidden",
          )}
        >
          <MessageThread
            conversation={header}
            thread={thread}
            flow={flow}
            showSource={multi}
            onBack={() => openConversation(null)}
            onRetry={() => openConversation(activeConversationId)}
            onOpenListing={header?.listing_record_id
              ? () => openListing(header.listing_record_id)
              : null}
          />
          {header && (
            // Keyed by conversation: side by side with the list, one composer
            // for every thread kept a reply typed to one buyer in the box for
            // the next, one Enter from being sent to the wrong person.
            <Composer
              key={activeConversationId}
              to={header.counterparty}
              pinned={flow}
              disabled={!messages.available}
              disabledNote={messages.message}
              lastOwn={lastOwn}
              onSend={(text) => sendMessage(activeConversationId, text)}
              onReload={() => openConversation(activeConversationId)}
            />
          )}
        </section>
      </div>
    </div>
  );
}

// The screen with nothing to list: signed out, or messaging not available.
function Lonely({ title, body, action }) {
  return (
    <div className="grid place-items-center py-12 desk:py-20 text-center">
      <div className="max-w-sm flex flex-col items-center">
        <StateIllustration name="empty-messages" />
        <h1 className="mt-4 font-display font-bold text-2xl text-ink">{title}</h1>
        <p className="mt-2 text-15 text-ink-secondary">{body}</p>
        {action && <div className="mt-5">{action}</div>}
      </div>
    </div>
  );
}

// How long a first load may take before the screen stops saying "loading"
// and offers to try again. A failed load leaves the inbox as it was
// (store.jsx), and "as it was" before the first load is nothing at all.
const SLOW_FIRST_LOAD_MS = 8000;

// An inbox with nothing in it: why, and what to do about it. The reason
// matters more than the emptiness -- "Reconnect eBay" can be acted on, "no
// messages" can't -- and before the first answer there is no reason yet,
// only a wait.
function InboxEmpty({
  messages, filtered, sourceLabel, sourceLabels, onConnect, onRetry, onShowAll,
}) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (messages.loaded) return undefined;
    const t = setTimeout(() => setSlow(true), SLOW_FIRST_LOAD_MS);
    return () => clearTimeout(t);
  }, [messages.loaded]);

  if (!messages.loaded) {
    return (
      <div role="status" className="px-5 py-10 text-center">
        <p className="text-15 text-ink-secondary">
          {slow ? "Your messages are taking a while to load." : "Loading your messages…"}
        </p>
        {slow && (
          <Button variant="secondary" size="md" className="mt-4" onClick={onRetry}>
            Try again
          </Button>
        )}
      </div>
    );
  }

  if (filtered) {
    return (
      <div className="px-5 py-10 text-center">
        <p className="text-15 text-ink-secondary">
          No messages from {sourceLabel || "this marketplace"} yet.
        </p>
        <Button variant="secondary" size="md" className="mt-4" onClick={onShowAll}>
          Show all messages
        </Button>
      </div>
    );
  }

  // No reason given and nowhere to get messages from is the same as not
  // connected (inboxEmptyCopy reads it that way too).
  const reason = messages.reason || (sourceLabels.length ? "" : "not_connected");
  const where = sourceLabels.length ? sourceLabels.join(" or ") : "eBay";
  const heading = reason === "error" ? "Messages didn't load"
    : reason === "needs_reconnect" ? "eBay needs reconnecting"
    : reason === "not_connected" || reason === "disabled" ? "Connect eBay to see messages"
    : "No messages yet";
  // What the server said, or what to do about the reason; nothing when the
  // heading has already said it.
  const detail = messages.message
    || (reason === "needs_reconnect" || reason === "error" ? inboxEmptyCopy(messages) : "");
  return (
    <div className="px-5 py-8 flex flex-col items-center text-center">
      <StateIllustration name="empty-messages" className="w-28" />
      <h2 className="mt-3 font-display font-bold text-lg text-ink">{heading}</h2>
      <p className="mt-2 max-w-sm text-15 text-ink-secondary">
        When a buyer asks about one of your {where} listings, the conversation
        shows up here, and you can answer it without leaving the app.
      </p>
      {detail && (
        <p className="mt-2 max-w-sm text-15 text-ink">{detail}</p>
      )}
      {(reason === "not_connected" || reason === "disabled") && (
        <Button variant="primary" size="md" className="mt-4" onClick={onConnect}>
          Connect eBay
        </Button>
      )}
      {reason === "needs_reconnect" && (
        <Button variant="primary" size="md" className="mt-4" onClick={onConnect}>
          Reconnect eBay
        </Button>
      )}
      {reason === "error" && (
        <Button variant="secondary" size="md" className="mt-4" onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  );
}
