/* The one place the app says it has lost its connection: a quiet strip under
 * the app bar, driven by lib/connectivity.
 *
 * Before it, airplane mode looked exactly like a working app until a tap
 * failed, and then like a broken one ("the server may be starting up").
 *
 * It says only what is true today, and promises nothing:
 *
 *   offline       the phone says it has no network.
 *   unreachable   the phone thinks it is online, but a request got no answer
 *                 (hotel wifi, one bar, the server down): a different thing
 *                 for the seller to check, so different words.
 *   back online   for a few seconds after either, then nothing.
 *
 * No queue, no sync, no "your changes are saved": whether something done
 * offline is kept is for the screen that holds it to say (the editor's save
 * state), not for a strip that cannot see it. And no button: there is
 * nothing here to press that would help.
 *
 * It sits in the page's flow, so it pushes the screen down instead of
 * covering anything: not the app bar, not the sticky bars that stop under
 * it, not a control. The live region stays on the page while there is
 * nothing to say, empty, so each change is read out once; a region inserted
 * together with its words is often not read at all.
 */
import { useEffect, useState } from "react";
import { CircleCheck, CloudOff, WifiOff } from "lucide-react";
import { useConnectivity } from "@/lib/connectivity";
import { cn } from "@/lib/utils";

/** How long "Back online." stays up once the connection returns. */
export const BACK_ONLINE_MS = 4000;

const SAY = {
  offline: {
    Icon: WifiOff,
    title: "You're offline.",
    body: "Nothing can be sent until you reconnect.",
  },
  unreachable: {
    Icon: CloudOff,
    title: "Can't reach Thryft Shop right now.",
    body: "Check your connection, then try again.",
  },
  back: { Icon: CircleCheck, title: "Back online.", body: "" },
};

export function OfflineBanner({ className }) {
  const state = useConnectivity();
  // "Back online" is a change, not a state: it follows a spell offline or
  // unreachable, never the app simply starting online. Worked out while
  // drawing (React's pattern for state that follows a value), so the first
  // draw after the change already says it.
  const [was, setWas] = useState(state);
  const [back, setBack] = useState(false);
  if (was !== state) {
    setWas(state);
    setBack(state === "online");
  }
  useEffect(() => {
    if (!back) return undefined;
    const timer = setTimeout(() => setBack(false), BACK_ONLINE_MS);
    return () => clearTimeout(timer);
  }, [back]);

  const say = state === "online" ? (back ? SAY.back : null) : SAY[state];
  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-banner="connection"
      data-state={say ? (state === "online" ? "back" : state) : "online"}
      className={className}
    >
      {say && (
        <p className="mb-4 flex items-start gap-2.5 rounded-card border border-line bg-bg-sunken px-3.5 py-2.5 text-sm text-ink">
          {/* Sized in em, so it grows with the words at a large text size. */}
          <say.Icon
            aria-hidden
            className={cn(
              "shrink-0 size-[1.2em] mt-[0.1em]",
              state === "online" ? "text-success-ink" : "text-ink-secondary",
            )}
          />
          <span>
            <span className="font-semibold">{say.title}</span>
            {say.body && <span className="text-ink-secondary"> {say.body}</span>}
          </span>
        </p>
      )}
    </div>
  );
}
