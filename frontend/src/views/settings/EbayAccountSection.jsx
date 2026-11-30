import { useState } from "react";
import {
  AlertTriangle, BadgeCheck, ExternalLink, Link2, RefreshCw, Unlink, Wallet,
} from "lucide-react";
import { api, postJson, startConnect } from "@/lib/api";
import { useApp } from "@/store";
import { Button } from "@/components/ui/Button";
import { Menu } from "@/components/ui/Menu";
import { TagPill } from "@/components/ui/badges";
import { Skeleton } from "@/components/ui/Skeleton";
import { useToast } from "@/components/ui/Toaster";
import { useSettings } from "./context";
import { ForeignListingsNotice } from "./ForeignListingsNotice";

const SELLER_HUB = "https://www.ebay.com/sh/ovw";

// eBay's payments-program status, as a pill a seller can read. OPTED_IN is
// what a finished payout setup looks like; anything else is worth a glance.
function paymentsTone(status) {
  const s = String(status || "").toUpperCase();
  if (!s) return null;
  if (s === "OPTED_IN") return { tone: "green", label: "Payouts set up" };
  return { tone: "yellow", label: `Payouts: ${s.replace(/_/g, " ").toLowerCase()}` };
}

/**
 * The account every listing publishes to, and what eBay says about it.
 *
 * One card: who is connected, what eBay says about the account that would
 * stop a publish (payouts, the monthly selling limit, an unfinished
 * registration), a link to Seller Hub, and the once-a-year actions behind
 * one ⋯ menu. Those used to be a row of four buttons — check payouts,
 * Seller Hub, refresh, disconnect — under a row of jargon chips naming the
 * eBay programs the account is in; neither row was ever pressed twice. The
 * deployment environment is not printed beside the username: a seller
 * cannot act on it, and the payments check deliberately stopped exposing it.
 */
export function EbayAccountSection() {
  const { ebay, loadEbayStatus } = useApp();
  const { toast, confirm } = useToast();
  const { overview, overviewLoading, loadOverview, resetPolicies } = useSettings();
  const [checking, setChecking] = useState(false);

  const disconnect = async () => {
    if (!(await confirm({
      title: "Disconnect this eBay account?",
      message: "To switch accounts, sign out of eBay in your browser first — or it may reconnect this one.",
      confirmLabel: "Disconnect",
      danger: true,
    }))) return;
    try {
      await postJson("/api/ebay/disconnect", {});
      await loadEbayStatus();
      resetPolicies();
      toast("Disconnected.", { kind: "success" });
    } catch (e) {
      toast(`Couldn't disconnect: ${e.message}`, { kind: "error" });
    }
  };

  const checkPayout = async () => {
    setChecking(true);
    try {
      // The server answers with a product STATE and the sentence to show —
      // never the environment, a raw status or eBay's whole body.
      const s = await api("/api/ebay/payments-status");
      const KIND = {
        ready: "success",
        action_required: "warning",
        reconnect_required: "warning",
        unavailable: "warning",
        contact_support: "error",
      };
      toast(s.message, { kind: KIND[s.state] || "warning" });
    } catch (e) {
      toast(`Payments check failed: ${e.message}`, { kind: "error" });
    } finally {
      setChecking(false);
    }
  };

  const connect = () => startConnect("/api/ebay/connect").catch((e) =>
    toast(`Couldn't open the connect screen: ${e.message}`, { kind: "error" }));

  if (!ebay.connected) {
    return (
      <div className="flex flex-col gap-4">
        <p className="text-sm text-ink-secondary">
          Not connected. Publishing runs as a dry run until you connect.
        </p>
        {ebay.oauth_ready ? (
          <div>
            <Button variant="primary" onClick={connect}>
              <Link2 aria-hidden /> Connect eBay
            </Button>
          </div>
        ) : (
          <div className="rounded-tile bg-warning-soft border border-warning/30 p-4 flex gap-3">
            <AlertTriangle size={18} className="text-warning shrink-0 mt-0.5" aria-hidden />
            <div className="text-sm min-w-0">
              <p className="font-bold text-ink">“Sign in with eBay” isn’t set up on the server</p>
              {(ebay.oauth_missing || []).length > 0 ? (
                <p className="text-ink-secondary mt-0.5">
                  Missing on the server:{" "}
                  {ebay.oauth_missing.map((name, i) => (
                    <span key={name}>
                      {i > 0 && ", "}
                      <code className="text-ink font-semibold">{name}</code>
                    </span>
                  ))}
                  . Publishing stays a dry run until set.
                </p>
              ) : (
                <p className="text-ink-secondary mt-0.5">
                  Set <code className="text-ink font-semibold">EBAY_CLIENT_ID</code>,{" "}
                  <code className="text-ink font-semibold">EBAY_CLIENT_SECRET</code> and{" "}
                  <code className="text-ink font-semibold">EBAY_RUNAME</code>{" "}
                  on the server. Publishing stays a dry run until then.
                </p>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }

  const o = overview && overview.connected ? overview : null;
  const privileges = o?.privileges || null;
  const programs = o?.programs || [];
  const programsKnown = Boolean(o?.programs_known);
  const payments = paymentsTone(o?.payments?.status);
  const hasPolicyProgram = programs.includes("SELLING_POLICY_MANAGEMENT");

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <span className="grid place-items-center size-10 rounded-[14px] bg-blue-soft text-blue shrink-0">
          <BadgeCheck size={20} aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          {ebay.username ? (
            <p className="font-semibold text-ink truncate">
              Connected as <strong>{ebay.username}</strong>
              {ebay.env === "sandbox" && (
                <TagPill tone="yellow" className="ml-2 align-middle">Sandbox</TagPill>
              )}
            </p>
          ) : (
            <p className="text-sm text-ink">
              Connected — <strong>reconnect</strong> to confirm which account.
            </p>
          )}
          {/* The second line: the link out, and eBay's payout status beside
              it — on the text column rather than at the row's end, so a
              phone never truncates the account name to make room for it. */}
          <p className="text-[13px] text-ink-secondary flex flex-wrap items-center gap-x-2 gap-y-1">
            {ebay.email && <span className="truncate">{ebay.email}</span>}
            <a href={SELLER_HUB} target="_blank" rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-semibold text-blue">
              Seller Hub <ExternalLink size={12} aria-hidden />
            </a>
            {payments && <TagPill tone={payments.tone}>{payments.label}</TagPill>}
          </p>
        </div>
        <Menu label="eBay account actions" size="iconSm" items={[
          { label: "Check payout setup", icon: <Wallet aria-hidden />,
            onSelect: checkPayout, disabled: checking },
          { label: "Refresh account details", icon: <RefreshCw aria-hidden />,
            onSelect: loadOverview, disabled: overviewLoading },
          { label: "Disconnect / switch account", icon: <Unlink aria-hidden />,
            danger: true, divider: true, onSelect: disconnect },
        ]} />
      </div>

      <ForeignListingsNotice />

      {overviewLoading && !o ? (
        <Skeleton className="h-10 rounded-tile" />
      ) : o ? (
        <>
          {/* Account health. Both of these stop a publish for a reason no
              listing field explains — an unfinished registration, and the
              monthly selling limit (eBay error 21919188). Rendered only when
              eBay actually answered: `privileges` is null when the lookup
              failed, and inventing "registration incomplete" from that would
              be a claim we cannot stand behind. */}
          {privileges && (!privileges.registration_complete || privileges.selling_limit) && (
            <div className="flex flex-col gap-1.5 rounded-tile bg-warning-soft border border-warning/30 p-3 text-[13px]">
              {!privileges.registration_complete && (
                <p className="text-ink flex gap-2">
                  <AlertTriangle size={15} className="text-warning shrink-0 mt-0.5" aria-hidden />
                  <span>
                    Finish your seller registration in Seller Hub — publishing fails until then.
                  </span>
                </p>
              )}
              {privileges.selling_limit && (
                <p className="text-ink-secondary">
                  Monthly selling limit:{" "}
                  {privileges.selling_limit.quantity != null
                    ? `${privileges.selling_limit.quantity} items`
                    : "no item cap"}
                  {privileges.selling_limit.amount
                    ? ` · ${privileges.selling_limit.amount} ${privileges.selling_limit.currency || ""}`.trimEnd()
                    : ""}
                </p>
              )}
            </div>
          )}
          {programsKnown && !hasPolicyProgram && (
            <p className="text-[13px] text-ink-secondary">
              Business policies are off — turn them on under Returns &amp; payment.
            </p>
          )}
        </>
      ) : overview && !overview.connected ? (
        <p className="text-[13px] text-ink-secondary">
          Couldn’t read the account details from eBay just now.
        </p>
      ) : null}
    </div>
  );
}
