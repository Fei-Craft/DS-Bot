// Fake Grok Bot routine-webhook endpoint for offline tests.
// Zero dependencies. Records every POST with auth header, body, byte count and timing.
// Behavior is switchable at runtime, per-request or globally.
//
// Modes: "ok" (200 JSON) | "500" | "slow" (never answers) | "flaky" (first n requests fail) | "down" is simulated by not listening.
import http from "node:http";

export async function startFakeWebhook({ host = "127.0.0.1", port = 0 } = {}) {
  const state = {
    mode: "ok",
    flakyFails: 0, // remaining leading failures when mode is "flaky"
    delayMs: 0, // extra latency before a normal response
    received: [], // { auth, contentType, body, raw, bytes, at, remoteAddress }
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      let body = null;
      let parseError = null;
      try {
        body = JSON.parse(raw.toString("utf8"));
      } catch (e) {
        parseError = e.message;
      }
      const record = {
        method: req.method,
        url: req.url,
        auth: req.headers.authorization ?? null,
        contentType: req.headers["content-type"] ?? null,
        body,
        parseError,
        raw: raw.toString("utf8"),
        bytes: raw.length,
        at: new Date().toISOString(),
      };
      state.received.push(record);

      const respond = () => {
        if (state.mode === "slow") return; // never answer; client must time out on its own
        if (state.mode === "redirect") {
          res.writeHead(302, { location: state.redirectTo ?? "http://127.0.0.1:1/internal", "content-type": "text/plain" });
          res.end("redirect");
          return;
        }
        if (state.mode === "400") {
          res.writeHead(400, { "content-type": "text/plain" });
          res.end("bad request");
          return;
        }
        if (state.mode === "421") {
          res.writeHead(421, { "content-type": "text/plain" });
          res.end("misdirected request");
          return;
        }
        if (state.mode === "500" || (state.mode === "flaky" && state.flakyFails > 0)) {
          if (state.mode === "flaky") state.flakyFails -= 1;
          res.writeHead(500, { "content-type": "text/plain" });
          res.end("boom");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"success":true}');
      };
      if (state.delayMs > 0 && state.mode !== "slow") setTimeout(respond, state.delayMs);
      else respond();
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();

  return {
    url: `http://${host}:${address.port}/automations/webhook/fake`,
    port: address.port,
    state,
    /** Reset counters and recordings between scenarios. */
    reset() {
      state.received = [];
      state.mode = "ok";
      state.flakyFails = 0;
      state.delayMs = 0;
    },
    /** Count posts matching a predicate. */
    count(pred = () => true) {
      return state.received.filter(pred).length;
    },
    /** Find the first recorded post matching a predicate. */
    find(pred) {
      return state.received.find(pred);
    },
    /** Wait until a matching post arrives. */
    async waitFor(pred, ms = 10000, every = 50) {
      const end = Date.now() + ms;
      for (;;) {
        const hit = state.received.find(pred);
        if (hit) return hit;
        if (Date.now() > end) throw new Error("timed out waiting for webhook post");
        await new Promise((r) => setTimeout(r, every));
      }
    },
    async close() {
      // Slow-mode handlers leave connections open forever by design; without
      // force-closing them server.close() never returns.
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    },
  };
}
