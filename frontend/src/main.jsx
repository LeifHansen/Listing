import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@/styles/tokens.css";
import App from "@/App";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { installClientErrorReporting } from "@/lib/clientErrors";
import { installScreenHistory } from "@/lib/back";
import { installNativeShell } from "@/lib/nativeShell";
import { installStaleBuildReload } from "@/lib/staleBuild";

// Before createRoot, so a throw during the very first render is caught by the
// window handler even though the boundary below is not mounted yet. Installed
// here rather than in index.html: that file's inline script is CSP-hashed from
// the built output at startup, and a second one there could not reach the
// bundle's apiUrl anyway.
installClientErrorReporting();
// Back goes to the previous screen, not out of the app (lib/back).
installScreenHistory();
// The shell's links and Android's back button (a no-op on the web; see
// lib/nativeShell).
installNativeShell();
// A screen loaded on first use whose file a deploy replaced (lib/staleBuild).
installStaleBuildReload();

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
