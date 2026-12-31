import { Component } from "react";
import { reportClientError } from "@/lib/clientErrors";

// The only React API for catching a render crash is a class component, so
// this is one of the two classes in the codebase (the other is lib/lazyRoute's
// RouteBoundary, which catches a screen that failed to load or draw in place
// of that screen, inside the bars; this one catches everything else). No new
// dependency: react-error-boundary would be a package to carry for forty lines.
//
// Before this, a throw during render unmounted the whole tree and left a white
// screen. The seller saw nothing, could do nothing, and the server never
// learned it had happened.
//
// It still calls console.error. That matters more than it looks: scripts/
// smoke.mjs fails the CI smoke gate on a page error, and it is the only gate
// that catches "a screen a seller cannot open". A boundary that swallowed the
// crash would make the app look healthier to CI while being just as broken.
export class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { failed: false };
  }

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error, info) {
    // Keep the crash visible to smoke.mjs and to anyone with devtools open.
    console.error(error);
    reportClientError("react", error, {
      componentStack: info && info.componentStack,
    });
  }

  render() {
    if (!this.state.failed) return this.props.children;
    if (this.props.fallback) return this.props.fallback;
    // Deliberately plain markup and inline styles: this renders precisely when
    // something in the tree is broken, so it must not depend on the design
    // system, the store, the toaster, or anything else that might be the
    // thing that just failed.
    //
    // Sized for a phone: the panel starts below the status bar (the shells
    // draw the page under it), the text is at reading size, and Reload is a
    // full finger's height. It only promises what is true: what the server
    // has is safe; something typed a moment ago may not have reached it.
    return (
      <div role="alert" style={{
        padding: "2rem 1.5rem", margin: "0 auto", maxWidth: "32rem",
        paddingTop: "max(3rem, calc(var(--safe-top, 0px) + 2rem))",
        fontFamily: "system-ui, sans-serif", textAlign: "center",
      }}>
        <h1 style={{ fontSize: "1.25rem", lineHeight: 1.3, marginBottom: "0.75rem" }}>
          This screen ran into a problem
        </h1>
        <p style={{ fontSize: "1rem", lineHeight: 1.5 }}>
          Your saved listings are safe on the server. Reloading usually
          fixes this.
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          style={{
            marginTop: "1.5rem", minHeight: "3rem", minWidth: "8rem", padding: "0.75rem 1.5rem",
            fontSize: "1rem", fontWeight: 600, cursor: "pointer", borderRadius: "0.75rem",
            border: "1px solid currentColor", background: "transparent", color: "inherit",
          }}
        >
          Reload
        </button>
      </div>
    );
  }
}
