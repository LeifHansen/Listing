import { useId } from "react";
import { ArrowRight, PlusCircle, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Skeleton } from "@/components/ui/Skeleton";
import { StateIllustration } from "@/components/ui/illustrations";
import { cn } from "@/lib/utils";

/* Home's one primary control, drawn from lib/dashboardNext's answer.

   On a phone it is a card of its own right under the greeting; on the
   desktop it sits in the greeting panel where "Continue" / "Create a listing"
   always was. Either way there is exactly one primary button on the screen —
   the tab bar's List is the other way to start a listing, and Home does not
   repeat it. */

const STARTS = ["first", "list"];
const PROBLEMS = ["unreachable", "unavailable"];

export const isProblem = (next) => PROBLEMS.includes(next?.kind);

function NextButton({ next, onGo, describedBy, className }) {
  const starts = STARTS.includes(next.kind);
  const retry = next.go?.to === "retry";
  return (
    <Button variant="primary" size="lg" onClick={() => onGo(next)}
      aria-describedby={describedBy} className={cn("max-w-full", className)}>
      {starts && <PlusCircle aria-hidden />}
      {retry && <RotateCw aria-hidden />}
      {/* One line, cut short only at ordinary text sizes (a long draft title);
          at a large OS text size the button grows and the label wraps, so
          "List your first item" is never "List your first …". */}
      <span className="min-w-0 truncate bigtext:overflow-visible bigtext:whitespace-normal">
        {next.label}
      </span>
      {!starts && !retry && <ArrowRight aria-hidden className="shrink-0" />}
    </Button>
  );
}

function LoginButton({ onLogin, className }) {
  return (
    <Button variant="ghost" size="lg" onClick={onLogin} className={className}>
      Log in to save your work
    </Button>
  );
}

/** The phone's card. `art` names the state-kit drawing for a problem. */
export function NextActionCard({ next, onGo, onLogin, signedOut = false, art }) {
  const detailId = useId();
  if (next.kind === "loading") {
    return (
      <Card className="p-5" aria-busy="true">
        <Skeleton className="h-4 w-20" />
        <Skeleton className="mt-3 h-13 w-full rounded-button" />
        <Skeleton className="mt-3 h-4 w-2/3" />
        <span className="sr-only">Loading your store</span>
      </Card>
    );
  }
  if (isProblem(next)) {
    return (
      <Card className="p-5">
        {/* The drawing gives way on the narrowest phones: beside it the
            words had half the card's width, wrapped to six lines, and pushed
            the one button the card exists for under the tab bar. */}
        <div className="flex items-start gap-4">
          {art && <StateIllustration name={art} className="w-20 -my-1 max-[359px]:hidden" />}
          <div className="min-w-0 flex-1">
            <h2 className="text-17 font-bold leading-snug text-ink">{next.title}</h2>
            <p id={detailId} className="mt-1 text-14 text-ink-secondary">{next.detail}</p>
          </div>
        </div>
        <NextButton next={next} onGo={onGo} describedBy={detailId} className="mt-4 w-full" />
      </Card>
    );
  }
  return (
    <Card className="p-5">
      <h2 className="text-14 font-semibold text-ink-secondary">Next up</h2>
      <NextButton next={next} onGo={onGo} describedBy={next.detail ? detailId : undefined}
        className="mt-2.5 w-full" />
      {next.detail && (
        <p id={detailId} className="mt-2.5 text-14 text-ink-secondary">{next.detail}</p>
      )}
      {signedOut && <LoginButton onLogin={onLogin} className="mt-2 w-full" />}
    </Card>
  );
}

/** The desktop greeting panel's row: the same answer, drawn inline. */
export function NextActionInline({ next, onGo, onLogin, signedOut = false }) {
  const detailId = useId();
  if (next.kind === "loading") {
    return (
      <div className="mt-5" aria-busy="true">
        <Skeleton className="h-12 w-60 rounded-button" />
        <span className="sr-only">Loading your store</span>
      </div>
    );
  }
  if (isProblem(next)) {
    return (
      <div className="mt-5">
        <p className="text-15 font-semibold text-ink">{next.title}</p>
        <p id={detailId} className="mt-0.5 text-14 text-ink-secondary">{next.detail}</p>
        <NextButton next={next} onGo={onGo} describedBy={detailId} className="mt-3.5" />
      </div>
    );
  }
  return (
    <div className="mt-5">
      <div className="flex flex-wrap items-center gap-2.5">
        <NextButton next={next} onGo={onGo}
          describedBy={next.detail ? detailId : undefined} />
        {signedOut && <LoginButton onLogin={onLogin} />}
      </div>
      {next.detail && (
        <p id={detailId} className="mt-2 text-14 text-ink-secondary">{next.detail}</p>
      )}
    </div>
  );
}
