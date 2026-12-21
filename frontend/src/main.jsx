import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MotionConfig } from "framer-motion";
import "@/styles/tokens.css";
import App from "@/App";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { installAppLifecycle } from "@/lib/appLifecycle";
import { installClientErrorReporting } from "@/lib/clientErrors";
import { installConnectivity } from "@/lib/connectivity";
import { installScreenHistory } from "@/lib/back";
import { installScrollMemory } from "@/lib/scrollMemory";
import { installNativeShell, installSystemBars } from "@/lib/nativeShell";
import { installStaleBuildReload } from "@/lib/staleBuild";
import { onlyPreloading } from "@/lib/lazyRoute";
import { installTextScale } from "@/lib/textScale";
import { installViewport } from "@/lib/viewport";
import { captureResetLink } from "@/lib/resetLink";

// A password-reset link's token out of the address bar first of all, before
// the screen history copies the address into its entries or anything that
// reports errors can read it (lib/resetLink).
captureResetLink();

// Before createRoot, so a throw during the very first render is caught by the
// window handler even though the boundary below is not mounted yet. Installed
// here rather than in index.html: that file's inline script is CSP-hashed from
// the built output at startup, and a second one there could not reach the
// bundle's apiUrl anyway.
installClientErrorReporting();
// Back goes to the previous screen, not out of the app (lib/back).
installScreenHistory();
// Each screen's scroll position, kept by the app rather than the browser
// (lib/scrollMemory).
installScrollMemory();
// The shell's links and Android's back button (a no-op on the web; see
// lib/nativeShell).
installNativeShell();
// The status bar's icons, and the browser's bar colour, on the app's theme
// rather than the phone's (lib/nativeShell).
installSystemBars();
// A screen loaded on first use whose file a deploy replaced (lib/staleBuild);
// not one fetched ahead of time that nobody is waiting for (lib/lazyRoute).
installStaleBuildReload(window, { onlyPreloading });
// The phone's text-size setting, before anything is drawn at the wrong size
// (a no-op on the web; see lib/textScale).
installTextScale();
// The keyboard and the screen's edges, as CSS variables (lib/viewport).
installViewport();
// The app leaving the screen and coming back, heard once from whichever of
// the browser or the OS says it (lib/appLifecycle).
installAppLifecycle();
// No network, or a server that is not answering: two different things
// (lib/connectivity).
installConnectivity();

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <ErrorBoundary>
      {/* "Reduce Motion" is honoured in one place for every animation the
          app makes through Framer Motion: things still appear and fade, they
          stop sliding, scaling and springing. The CSS animations have their
          own switch at the end of styles/tokens.css. */}
      <MotionConfig reducedMotion="user">
        <App />
      </MotionConfig>
    </ErrorBoundary>
  </StrictMode>,
);
