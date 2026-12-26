// Formal independent suite: delegate outbound behavior and requestId idempotency.
// Independent of the implementation's own smoke tests — drives the real MCP
// server over stdio against the fake webhook, with an isolated state dir.
import assert from "node:assert/strict";
import { test, before, after, beforeEach } from "node:test";
import { startFakeWebhook } from "./harness/fake-webhook.mjs";
import {
  buildServerEnv,
  mkStateDir,
  startServer,
  callOk,
  callErr,
  delegateAndCapture,
  TEST_KEY,
} from "./harness/bridge-env.mjs";
import fs from "node:fs";

let fake;
let stateDir;
let env;
let client;

before(async () => {
  fake = await startFakeWebhook();
  stateDir = mkStateDir();
  env = buildServerEnv({ harnessUrl: fake.url, stateDir });
  client = await startServer(env);
});

after(async () => {
  await client?.close();
  await fake?.close();
  fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

beforeEach(() => {
  fake.reset();
});

const ARGS = () => ({ requestId: `req-${Math.random().toString(36).slice(2, 12)}`, target: "research", prompt: "summarize the thing" });

test("happy path: exactly one POST, Bearer auth, payload contract, deduplicated=false", async () => {
  const { view, post } = await delegateAndCapture(client, fake, ARGS());
  assert.equal(post.auth, `Bearer ${TEST_KEY}`);
  assert.equal(post.body.source, "ds-bot-grok-bridge");
  assert.match(post.body.jobId, /^job_[0-9a-f]{32}$/);
  assert.equal(typeof post.body.replyToken, "string");
  assert.ok(post.body.replyToken.length >= 32, "replyToken should be high-entropy");
  assert.equal(post.body.reply.mode, "local-cli");
  assert.equal(view.status, "waiting");
  assert.equal(view.deduplicated, false);
  assert.ok(!String(JSON.stringify(post.body)).includes(TEST_KEY), "key must not appear inside the payload body");
});

test("requestId required and validated: missing/short/illegal all rejected with zero POST", async () => {
  const base = ARGS();
  for (const bad of [undefined, "short", "has space1234", "-leading-hyphen", "x".repeat(200)]) {
    const args = { ...base, requestId: bad };
    if (bad === undefined) delete args.requestId;
    const err = await callErr(client, "delegate", args);
    assert.equal(err.code, "invalid_args");
  }
  assert.equal(fake.count(), 0);
});

test("identical replay returns the same job with zero new POST, even in waiting state", async () => {
  const args = ARGS();
  const { view: first } = await delegateAndCapture(client, fake, args);
  const second = await callOk(client, "delegate", args, { timeoutMs: 15000 });
  assert.equal(second.jobId, first.jobId);
  assert.equal(second.deduplicated, true);
  assert.equal(fake.count(), 1, "no new POST may be made for an identical replay");
});

test("same requestId with different content is a conflict with zero new POST", async () => {
  const args = ARGS();
  await delegateAndCapture(client, fake, args);
  const err = await callErr(client, "delegate", { ...args, prompt: "different content" });
  assert.equal(err.code, "conflict");
  assert.equal(fake.count(), 1);
  const err2 = await callErr(client, "delegate", { ...args, timeoutMs: 999999 });
  assert.equal(err2.code, "conflict");
  assert.equal(fake.count(), 1);
});

test("concurrent duplicate requestId: exactly one job and one POST", async () => {
  const args = ARGS();
  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      client.callTool("delegate", args, { timeoutMs: 30000 }).then((r) => JSON.parse(r.content[0].text)),
    ),
  );
  const jobIds = new Set(results.map((r) => r.jobId));
  assert.equal(jobIds.size, 1, `expected one job, got ${[...jobIds].join(",")}`);
  const posts = fake.count((r) => r.body && r.body.jobId === results[0].jobId);
  assert.equal(posts, 1, "exactly one POST may leave the machine");
  const fresh = results.filter((r) => r.deduplicated === false);
  const dedup = results.filter((r) => r.deduplicated === true);
  assert.equal(fresh.length + dedup.length, 10);
  assert.ok(fresh.length <= 1, "at most one caller may be told it was the original submission");
});

test("cross-process idempotency: restart the server, replay is deduplicated with zero new POST", async () => {
  const args = ARGS();
  const { view: first } = await delegateAndCapture(client, fake, args);
  await client.close();
  client = await startServer(env);
  const second = await callOk(client, "delegate", args, { timeoutMs: 15000 });
  assert.equal(second.jobId, first.jobId);
  assert.equal(second.deduplicated, true);
  assert.equal(fake.count(), 1, "the idempotency record survived the restart");
});

test("crash window: kill the server mid-hanging-POST, restart, replay deduplicates without re-posting", async () => {
  fake.reset();
  fake.state.mode = "slow"; // the POST never gets a verdict
  const args = ARGS();
  const killer = await startServer(env);
  const inflight = killer.callTool("delegate", args, { timeoutMs: 60000 }).catch((e) => e);
  // wait until the POST actually arrived at the endpoint, then kill the server mid-flight
  await fake.waitFor(() => true, 15000);
  killer.proc.kill("SIGKILL");
  await inflight; // settles as an error — the client lost its server
  await client.close();
  await fake.close();
  fake = await startFakeWebhook(); // fresh endpoint (old one keeps hanging sockets out of scope)
  env = buildServerEnv({ harnessUrl: fake.url, stateDir });
  client = await startServer(env);
  const replay = await callOk(client, "delegate", args, { timeoutMs: 15000 });
  assert.equal(replay.deduplicated, true);
  assert.ok(replay.jobId, "the original job id is returned");
  assert.equal(fake.count(), 0, "no new POST after a crash-window replay");
  const err = await callErr(client, "delegate", { ...args, prompt: "tampered" });
  assert.equal(err.code, "conflict");
});

test("500 response: job becomes unknown, POST count stays exactly 1 (no automatic resend)", async () => {
  fake.state.mode = "500";
  const before = fake.count();
  const view = await callOk(client, "delegate", ARGS(), { timeoutMs: 30000 });
  assert.equal(view.status, "unknown");
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(fake.count() - before, 1, "no resend after a 500");
  fake.state.mode = "ok";
});

test("connection refused: fast failure, job unknown, exactly one attempt", async () => {
  const deadEnv = buildServerEnv({ harnessUrl: "http://127.0.0.1:1/x", stateDir });
  const deadClient = await startServer(deadEnv);
  try {
    const started = Date.now();
    const view = await callOk(deadClient, "delegate", ARGS(), { timeoutMs: 30000 });
    assert.equal(view.status, "unknown");
    assert.ok(Date.now() - started < 15000, "connection-refused must fail fast");
  } finally {
    await deadClient.close();
  }
});

test("slow endpoint: submit verdict times out into unknown and nothing is resent", async () => {
  fake.state.mode = "slow";
  const before = fake.count();
  // WEBHOOK_TIMEOUT_MS is 20s; grant the tool call 30s. This is the slowest
  // test in the suite by design — it measures the real timeout budget.
  const view = await callOk(client, "delegate", ARGS(), { timeoutMs: 35000 });
  assert.equal(view.status, "unknown");
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(fake.count() - before, 1, "no resend after a timeout");
  fake.state.mode = "ok";
}, { timeout: 45000 });

test("redirect (302) is treated as a definitive rejection: job failed, never followed, exactly one POST", async () => {
  fake.state.mode = "redirect";
  const before = fake.count();
  const view = await callOk(client, "delegate", ARGS(), { timeoutMs: 30000 });
  assert.equal(view.status, "failed");
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(fake.count() - before, 1, "a redirect must not be followed or retried");
  fake.state.mode = "ok";
});

test("400 response: definitive rejection, job failed, no errorDetail on the model surface", async () => {
  fake.state.mode = "400";
  const view = await callOk(client, "delegate", ARGS(), { timeoutMs: 30000 });
  assert.equal(view.status, "failed");
  assert.equal(view.errorDetail, undefined, "raw response body must not reach the model surface");
  assert.ok(typeof view.error === "string");
  fake.state.mode = "ok";
});

test("prompt size limit: 64KiB+1 rejected before any POST; exactly-64KiB accepted", async () => {
  const args = ARGS();
  const big = "x".repeat(64 * 1024 + 1);
  const err = await callErr(client, "delegate", { ...args, prompt: big });
  assert.equal(err.code, "invalid_args");
  const exact = ARGS();
  const okView = await callOk(client, "delegate", { ...exact, prompt: "x".repeat(64 * 1024) }, { timeoutMs: 30000 });
  assert.equal(okView.status, "waiting");
});

test("job ids are 128-bit unique across many delegations", async () => {
  const views = [];
  for (let i = 0; i < 8; i++) {
    views.push(await callOk(client, "delegate", ARGS(), { timeoutMs: 30000 }));
  }
  const ids = views.map((v) => v.jobId);
  assert.equal(new Set(ids).size, 8);
  for (const id of ids) assert.match(id, /^job_[0-9a-f]{32}$/);
});

test("server stdout stays pure JSON-RPC for the whole suite", async () => {
  assert.deepEqual(client.stdoutViolations(), []);
});
