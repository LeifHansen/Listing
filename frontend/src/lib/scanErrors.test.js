/* What a seller in a shop is told when a scan does not finish.
 *
 * The scan used to pass lib/api's sentence straight through with "Scan
 * error:" in front: a publish's "check before trying again, so you don't end
 * up doing it twice" for a dropped upload, and "No vision backend is
 * configured (set GOOGLE_API_KEY or ANTHROPIC_API_KEY)" for a server without
 * an AI key. These tests hold the replacement: a sentence in the seller's
 * terms, the photo said to be kept, the right next step (try again, take a
 * new photo, sign in), and a lost identify answer checked for before the
 * charged call is made again. They also pin that a timeout is never read as
 * "nothing found". */
import { describe, expect, it } from "vitest";
import { describeSaveFailure, describeScanFailure } from "@/lib/scanErrors";

// What lib/api throws today for an answer that never came.
const timedOut = () => {
  const e = new Error("That took longer than 150s, so we stopped waiting — but it may still have gone through.",
    { cause: Object.assign(new Error("aborted"), { name: "AbortError" }) });
  e.unknownOutcome = true;
  return e;
};
const dropped = () => {
  const e = new Error("The connection dropped before we heard back, so we can't tell whether it went through.",
    { cause: new TypeError("Failed to fetch") });
  e.unknownOutcome = true;
  return e;
};
const http = (status, message) => Object.assign(new Error(message), { status });

describe("no answer", () => {
  it("a timeout is not a nothing-found, and keeps the photo", () => {
    const f = describeScanFailure(timedOut(), { stage: "identify" });
    expect(f.kind).toBe("timeout");
    expect(f.message).toContain("isn't a “nothing found”");
    expect(f.message).toContain("Your photo is kept here.");
    expect(f.retry).toBe(true);
  });

  it("an identify that lost its answer is checked for before it is run again", () => {
    expect(describeScanFailure(timedOut(), { stage: "identify" }).checkFirst).toBe(true);
    expect(describeScanFailure(dropped(), { stage: "identify" }).checkFirst).toBe(true);
    // Before the photo went up there is nothing on the server to find.
    expect(describeScanFailure(dropped(), { stage: "upload" }).checkFirst).toBe(false);
    // And an answer the server did give needs no checking.
    expect(describeScanFailure(http(503, "x"), { stage: "identify" }).checkFirst).toBe(false);
  });

  it("a dropped connection says so, never the publish advice", () => {
    const f = describeScanFailure(dropped(), { stage: "upload" });
    expect(f.kind).toBe("unreachable");
    expect(f.title).toBe("The connection dropped");
    expect(f.message).not.toMatch(/doing it twice|Check before trying again/);
    expect(f.art).toBe("connection-error");
  });

  it("no network at all is offline, with the offline art", () => {
    const f = describeScanFailure(null, { stage: "upload", connectivity: "offline" });
    expect(f.kind).toBe("offline");
    expect(f.message).toContain("It hasn't been sent.");
    expect(f.art).toBe("offline");
    expect(f.checkFirst).toBe(false);
  });

  it("reads the request layer's own label before guessing from the cause", () => {
    const e = Object.assign(new Error("x"), { kind: "timeout" });
    expect(describeScanFailure(e, { stage: "upload" }).kind).toBe("timeout");
    const off = Object.assign(new Error("x"), { kind: "offline" });
    expect(describeScanFailure(off, { stage: "upload" }).kind).toBe("offline");
  });

  it("a stop the seller asked for is a stop, not a failure", () => {
    const f = describeScanFailure(timedOut(), { stage: "identify", stopped: true });
    expect(f.kind).toBe("stopped");
    expect(f.title).toBe("Scan stopped");
    expect(f.checkFirst).toBe(true);
  });

  it("a bug in the code is not blamed on the network", () => {
    const f = describeScanFailure(new TypeError("x is undefined"), { stage: "identify" });
    expect(f.kind).toBe("unknown");
  });
});

describe("the server said no", () => {
  it("never shows the operator's configuration to the seller", () => {
    const f = describeScanFailure(http(400,
      "No vision backend is configured (set GOOGLE_API_KEY or ANTHROPIC_API_KEY); cannot identify images."),
      { stage: "upload" });
    expect(f.kind).toBe("unavailable");
    expect(f.title).toBe("Scanning isn't available right now");
    expect(`${f.title} ${f.message}`).not.toMatch(/GOOGLE|ANTHROPIC|backend|configured/);
    const shelf = describeScanFailure(http(400, "ANTHROPIC_API_KEY not configured."),
      { stage: "shelf", what: "shelf" });
    expect(shelf.kind).toBe("unavailable");
  });

  it("the server's AI account running dry is not the seller's token balance", () => {
    const f = describeScanFailure(http(402,
      "The Anthropic account is out of credits. Top it up at console.anthropic.com to keep generating listings."));
    expect(f.kind).toBe("unavailable");
    expect(f.message).not.toContain("console.anthropic.com");
    const mine = describeScanFailure(http(402, "You're out of AI tokens — more arrive on the 1st."));
    expect(mine.kind).toBe("tokens");
    expect(mine.message).toBe("You're out of AI tokens — more arrive on the 1st.");
  });

  it("signed out asks for a sign-in, and keeps the photo for after it", () => {
    for (const e of [http(401, "Log in to use AI features"),
                     Object.assign(http(401, "x"), { code: "login_required" })]) {
      const f = describeScanFailure(e, { stage: "identify" });
      expect(f.kind).toBe("signin");
      expect(f.action).toBe("signin");
      expect(f.message).toContain("Your photo is kept here.");
    }
  });

  it("a declined consent asks again rather than blaming the network", () => {
    const f = describeScanFailure(new Error("Photos aren't analyzed without your OK — you can agree any time."),
      { stage: "upload", consented: false });
    expect(f.kind).toBe("consent");
    expect(f.retry).toBe(true);
  });

  it("a busy AI asks for a minute", () => {
    expect(describeScanFailure(http(429, "busy")).kind).toBe("busy");
  });

  it("a photo the AI could not read needs a new photo, not a retry", () => {
    for (const e of [http(422, "Nothing to identify"), http(404, "No optimized images found for this session.")]) {
      const f = describeScanFailure(e, { stage: "identify" });
      expect(f.kind).toBe("unreadable");
      expect(f.retry).toBe(false);
    }
    const frames = describeScanFailure(http(400, "No readable frames."), { stage: "shelf", what: "shelf" });
    expect(frames.kind).toBe("unreadable");
    expect(frames.title).toBe("We couldn't read that video");
  });

  it("a server error keeps the photo and asks for another try", () => {
    const f = describeScanFailure(http(502, "AI request failed: boom"), { stage: "identify" });
    expect(f.kind).toBe("server");
    expect(f.message).not.toContain("boom");
    expect(f.retry).toBe(true);
  });
});

describe("saving a find", () => {
  it("offline, says it was not saved", () => {
    const f = describeSaveFailure(dropped(), { connectivity: "offline" });
    expect(f.message).toContain("hasn't been saved");
  });

  it("with the answer lost, says a second try is safe", () => {
    const f = describeSaveFailure(timedOut());
    expect(f.kind).toBe("unknown");
    expect(f.message).toContain("won't be added twice");
  });

  it("refused, is the server's own sentence, once", () => {
    const f = describeSaveFailure(http(503,
      "Couldn't save that to your inventory just now. Try again in a moment."));
    expect(f.message).toBe("Couldn't save that to your inventory just now. Try again in a moment.");
  });

  it("signed out, asks for a sign-in", () => {
    expect(describeSaveFailure(http(401, "Log in to save items to your inventory.")).action)
      .toBe("signin");
  });
});
