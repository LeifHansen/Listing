import { useEffect, useState } from "react";
import {
  CircleUserRound, LogIn, PackageCheck, SlidersHorizontal, Store, Truck, UserPlus,
} from "lucide-react";
import { useApp } from "@/store";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { PageHeader } from "@/components/ui/PageHeader";
import { AccountIllustration } from "@/components/ui/illustrations";
import { SettingsContext } from "./context";
import { useSettingsData } from "./useSettingsData";
import { JumpNav } from "./JumpNav";
import { SettingsSection, ROWS_CARD } from "./SettingsSection";
import { Disclosure } from "./Disclosure";
import { AccountHeader, ebayStatus } from "./AccountHeader";
import { EbayAccountSection } from "./EbayAccountSection";
import { ShippingSection } from "./ShippingSection";
import { ReturnsPaymentSection } from "./ReturnsPaymentSection";
import { SellingDefaultsSection } from "./SellingDefaultsSection";
import { DeleteAccountCard } from "./DeleteAccountCard";
import {
  AppearanceRow, BackgroundRemovalRow, CrossPostingRow, HelpRow, LegalRows, ProfileRow,
  SignInRows, TeachAiRow,
} from "./rows";

// The groups, top to bottom. The desktop jump nav lists them; on a phone
// each is a heading over a short list of rows.
const GROUPS = [
  { id: "selling", label: "Selling" },
  { id: "stores", label: "Marketplaces" },
  { id: "photos-ai", label: "Photos & AI" },
  { id: "you", label: "Profile" },
  { id: "help-legal", label: "Help & legal" },
  { id: "account", label: "Sign-in" },
  { id: "danger", label: "Delete account" },
];

// Every row a deep link (openSettings("shipping")) may name, so the screen
// can open it before scrolling to it. The ids are the ones the rest of the
// app already uses; "account" and "danger" are groups, always open.
export const ROW_IDS = [
  "selling-defaults", "shipping", "returns-payment", "ebay-account", "marketplaces",
  "bg-removal", "teach-ai", "profile", "appearance", "help",
];

/**
 * Account — who is signed in and where they sell, then everything that
 * account carries: the defaults applied to every publish, the marketplaces,
 * photos and AI, help, signing out, and leaving.
 *
 * On a phone it is a list. Each section is a row that opens in place, so the
 * screen is a page and a half of rows rather than five screens of forms with
 * Log out folded away at the bottom. On a desktop the same sections are open
 * on one long page, with the jump nav, as Settings always was.
 *
 * Every control saves on its own: switches and selects the moment they
 * change, typed fields with a Save on their card. There is no page-wide
 * Save, because there were two systems behind it (this app's defaults and
 * the seller's eBay account) and one button could not say honestly which
 * half had committed.
 */
export function SettingsView() {
  const { user, ebay, loadEbayStatus, openAuth, setAuthMode, settingsSection,
          clearSettingsSection } = useApp();
  const settings = useSettingsData();
  // This screen's own read of the eBay connection. The app reads it once at
  // boot and starts from an empty "not connected" until then; a seller who
  // lands here first (a reload on this tab) would otherwise be told they are
  // not connected for as long as that read takes. Read again on each visit,
  // which also catches a connection finished in another window.
  const uid = user?.id;
  const [ebayCheck, setEbayCheck] = useState(() => (ebay.connected ? "ok" : "checking"));
  useEffect(() => {
    if (uid == null) return undefined;
    let live = true;
    loadEbayStatus().then((s) => { if (live) setEbayCheck(s ? "ok" : "failed"); });
    return () => { live = false; };
  }, [uid, loadEbayStatus]);
  // Which row a deep link asked for. Captured before first paint so the row
  // renders open rather than opening after the scroll, and followed when a
  // link arrives while the page is already up (the documented "adjust state
  // when a prop changes" pattern, not an effect).
  const [openRow, setOpenRow] = useState(
    () => (ROW_IDS.includes(settingsSection) ? settingsSection : null));
  const [prevSection, setPrevSection] = useState(settingsSection);
  if (settingsSection !== prevSection) {
    setPrevSection(settingsSection);
    if (ROW_IDS.includes(settingsSection)) setOpenRow(settingsSection);
  }

  // A deep link lands on its row. After App.jsx's own scroll-to-top for the
  // view change, and only once — the request is cleared so the next plain
  // visit lands at the top again. Not before the account has loaded: until
  // then the page is the signed-out card and the rows do not exist, so a
  // link consumed at that moment would scroll to nothing and be gone by the
  // time they render. `user` in the deps re-runs it when they do.
  useEffect(() => {
    if (!settingsSection || !user) return undefined;
    const raf = requestAnimationFrame(() => {
      const el = document.getElementById(`settings-${settingsSection}`);
      if (el) {
        try {
          el.scrollIntoView({ behavior: "smooth", block: "start" });
        } catch {
          el.scrollIntoView();
        }
      }
      clearSettingsSection();
    });
    return () => cancelAnimationFrame(raf);
  }, [settingsSection, user, clearSettingsSection]);

  if (!user) {
    const start = (mode) => { setAuthMode(mode); openAuth(); };
    return (
      <div className="flex flex-col gap-6">
        <PageHeader icon={CircleUserRound} title="Account & settings" />
        <Card className="p-0">
          <div className="flex flex-col items-center text-center gap-3 py-10 px-6">
            <AccountIllustration className="mb-1" />
            <h2 className="text-lg font-bold text-ink">Your Thryft Shop account</h2>
            <p className="text-sm text-ink-secondary max-w-sm text-balance">
              An account keeps your listings, drafts and photos, connects your eBay
              shop, and remembers your selling defaults on every device you sign in on.
            </p>
            <div className="mt-2 flex flex-col sm:flex-row gap-2.5 w-full sm:w-auto">
              <Button variant="primary" size="lg" onClick={() => start("login")}>
                <LogIn aria-hidden /> Log in
              </Button>
              <Button variant="secondary" size="lg" onClick={() => start("signup")}>
                <UserPlus aria-hidden /> Create account
              </Button>
            </div>
          </div>
        </Card>
        {/* Signed out too: in the native app there's no address bar, so this
            is the only route to the policies and to help. */}
        <SettingsSection id="help-legal" title="Help & legal" cardClassName={ROWS_CARD}>
          <HelpRow openRow={openRow} />
          <LegalRows />
        </SettingsSection>
        <SettingsSection id="you" title="Display" cardClassName={ROWS_CARD}>
          <AppearanceRow openRow={openRow} />
        </SettingsSection>
      </div>
    );
  }

  return (
    <SettingsContext.Provider value={settings}>
      <div className="flex flex-col gap-5">
        <PageHeader icon={CircleUserRound} title="Account & settings" />
        <AccountHeader ebayCheck={ebayCheck} />
        <JumpNav sections={GROUPS} className="max-desk:hidden" />

        <div className="flex flex-col gap-7 desk:gap-8 mt-1">
          <SettingsSection id="selling" title="Selling settings" cardClassName={ROWS_CARD}>
            <Disclosure
              id="selling-defaults" icon={SlidersHorizontal} title="Selling defaults"
              summary="Offers, pricing, condition and quantity for new listings"
              openOnDesk defaultOpen={openRow === "selling-defaults"}
              expand={openRow === "selling-defaults"}
            >
              <SellingDefaultsSection />
            </Disclosure>
            <Disclosure
              id="shipping" icon={Truck} title="Shipping"
              summary="Where items ship from, shipping policy, handling time"
              openOnDesk defaultOpen={openRow === "shipping"} expand={openRow === "shipping"}
            >
              <ShippingSection />
            </Disclosure>
            <Disclosure
              id="returns-payment" icon={PackageCheck} title="Returns & payment"
              summary="The return and payment policies listings use"
              openOnDesk defaultOpen={openRow === "returns-payment"}
              expand={openRow === "returns-payment"}
            >
              <ReturnsPaymentSection />
            </Disclosure>
          </SettingsSection>

          <SettingsSection id="stores" title="Marketplaces" cardClassName={ROWS_CARD}>
            <Disclosure
              id="ebay-account" icon={Store} title="eBay account"
              summary={ebayStatus(ebay, ebayCheck).words}
              openOnDesk defaultOpen={openRow === "ebay-account"}
              expand={openRow === "ebay-account"}
            >
              <EbayAccountSection />
            </Disclosure>
            <CrossPostingRow openRow={openRow} />
          </SettingsSection>

          <SettingsSection id="photos-ai" title="Photos & AI" cardClassName={ROWS_CARD}>
            <BackgroundRemovalRow openRow={openRow} />
            <TeachAiRow openRow={openRow} />
            {/* DA-02 (next wave): the "AI & privacy" row mounts here, once
                the consent it shows can be read and changed from the
                account. No row until then. */}
          </SettingsSection>

          <SettingsSection id="you" title="Profile & appearance" cardClassName={ROWS_CARD}>
            <ProfileRow openRow={openRow} />
            <AppearanceRow openRow={openRow} />
          </SettingsSection>

          <SettingsSection id="help-legal" title="Help & legal" cardClassName={ROWS_CARD}>
            <HelpRow openRow={openRow} />
            <LegalRows />
          </SettingsSection>

          <SettingsSection id="account" title="Sign-in and security" cardClassName={ROWS_CARD}>
            <SignInRows />
          </SettingsSection>

          {/* Last, and set apart: the one thing on this screen that cannot be
              taken back. */}
          <div className="pt-6 border-t border-line">
            <SettingsSection id="danger" title="Delete account">
              <DeleteAccountCard />
            </SettingsSection>
          </div>
        </div>
      </div>
    </SettingsContext.Provider>
  );
}
