import { AlertTriangle } from "lucide-react";
import { useApp } from "@/store";
import { SUPPORT_EMAIL, supportMailto } from "@/lib/support";

/**
 * What a seller sees when this copy of the app cannot connect a marketplace
 * at all: that connecting isn't available, what that means for them, and
 * who to tell.
 *
 * This box used to say "isn't set up on the server" and list the server's
 * missing settings by their variable names (EBAY_CLIENT_ID and friends). A
 * seller can do nothing with those words, and a reviewer who meets them sees
 * an unfinished product. The names still matter to whoever runs the app, so
 * a superadmin sees them on a line of their own.
 */
export function ConnectUnavailable({ label, consequence, missing = [] }) {
  const { isSuperadmin } = useApp();
  return (
    <div className="rounded-tile bg-warning-soft border border-warning/30 p-4 flex gap-3">
      <AlertTriangle size={18} className="text-warning-ink shrink-0 mt-0.5" aria-hidden />
      <div className="text-sm min-w-0">
        <p className="font-bold text-ink">Connecting {label} isn’t available right now</p>
        <p className="text-ink-secondary mt-0.5">
          {consequence} Questions? Email{" "}
          <a href={supportMailto(`Connecting ${label}`)}
            className="font-semibold text-ink underline underline-offset-2 break-all">
            {SUPPORT_EMAIL}
          </a>.
        </p>
        {isSuperadmin && missing.length > 0 && (
          <p className="text-13 text-ink-secondary mt-2" data-admin-only>
            Admin: missing on the server:{" "}
            {missing.map((name, i) => (
              <span key={name}>
                {i > 0 && ", "}
                <code className="text-ink font-semibold break-all">{name}</code>
              </span>
            ))}
          </p>
        )}
      </div>
    </div>
  );
}
