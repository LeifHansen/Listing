/* One request that sends a large body and says how much of it has gone.
 *
 * fetch() cannot report upload progress, so a pile of photos used to leave
 * in one request with no bar and no way to stop it, under a single
 * five-minute wall-clock deadline: on a slow uplink the deadline arrived
 * part way through and everything already sent was thrown away, however
 * steadily the bytes had been moving.
 *
 * XMLHttpRequest can. This is the transport alone — no session, no consent,
 * no error sentences (lib/api.js `uploadForm` adds those) — so that it can
 * be tested with a stand-in XMLHttpRequest and nothing else:
 *
 *   sendWithProgress(url, {
 *     method, body, headers, signal,
 *     idleTimeoutMs,    // give up when no byte has moved for this long
 *     answerTimeoutMs,  // after the last byte, how long to wait for the reply
 *     onProgress,       // ({ loaded, total, fraction, sent }) as bytes leave;
 *                       //   `sent` turns true once the whole body is out
 *   }) -> Promise<{ status, statusText, text, header(name) }>
 *
 * It rejects with an Error whose `why` is "aborted" (the caller's signal),
 * "idle" (the inactivity deadline), "answer" (the reply deadline) or
 * "network" (the connection failed), plus `bytesSent` and `bodySent`. A
 * body that did not finish leaving cannot have been acted on — the server
 * reads a whole multipart form before it does anything with it — which is
 * the difference between "it wasn't sent" and "check before trying again".
 */

function failure(why, { bytesSent, bodySent }) {
  const err = new Error(`Upload ended: ${why}`);
  err.why = why;
  err.bytesSent = bytesSent;
  err.bodySent = bodySent;
  return err;
}

function headerReader(xhr) {
  return (name) => {
    try {
      return xhr.getResponseHeader(name);
    } catch (e) {
      return null;
    }
  };
}

export function sendWithProgress(url, {
  method = "POST", body, headers = {}, signal,
  idleTimeoutMs = 0, answerTimeoutMs = 0, onProgress,
} = {}) {
  return new Promise((resolve, reject) => {
    const state = { bytesSent: 0, bodySent: false };
    if (signal?.aborted) {
      reject(failure("aborted", state));
      return;
    }
    const xhr = new XMLHttpRequest();
    let why = null;
    let timer = null;
    let total = null;
    let settled = false;

    const clearTimer = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const stop = (reason) => {
      if (settled || why) return;
      why = reason;
      clearTimer();
      try { xhr.abort(); } catch (e) { /* already over */ }
    };
    const arm = (ms, reason) => {
      clearTimer();
      if (ms > 0) timer = setTimeout(() => stop(reason), ms);
    };
    const onAbort = () => stop("aborted");
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimer();
      signal?.removeEventListener?.("abort", onAbort);
      fn();
    };
    const report = () => {
      if (!onProgress) return;
      try {
        onProgress({
          loaded: state.bytesSent,
          total,
          fraction: total ? Math.min(1, state.bytesSent / total) : null,
          sent: state.bodySent,
        });
      } catch (e) { /* display-only */ }
    };

    xhr.open(method, url);
    for (const [name, value] of Object.entries(headers || {})) {
      xhr.setRequestHeader(name, value);
    }
    if (xhr.upload) {
      xhr.upload.onprogress = (e) => {
        state.bytesSent = e.loaded;
        if (e.lengthComputable) total = e.total;
        // Bytes moved: the connection is alive, whatever the size of the
        // pile. Only a silence this long ends it.
        if (!state.bodySent) arm(idleTimeoutMs, "idle");
        report();
      };
      xhr.upload.onload = () => {
        state.bodySent = true;
        if (total != null) state.bytesSent = total;
        // Everything is out; from here the server is working on it, and the
        // wait is for its answer rather than for bytes.
        arm(answerTimeoutMs, "answer");
        report();
      };
    }
    xhr.onload = () => finish(() => resolve({
      status: xhr.status,
      statusText: xhr.statusText || "",
      text: xhr.responseText,
      header: headerReader(xhr),
    }));
    xhr.onerror = () => finish(() => reject(failure("network", state)));
    xhr.onabort = () => finish(() => reject(failure(why || "aborted", state)));
    xhr.ontimeout = () => finish(() => reject(failure("idle", state)));

    signal?.addEventListener?.("abort", onAbort, { once: true });
    arm(idleTimeoutMs, "idle");
    try {
      xhr.send(body);
    } catch (e) {
      finish(() => reject(failure("network", state)));
    }
  });
}
