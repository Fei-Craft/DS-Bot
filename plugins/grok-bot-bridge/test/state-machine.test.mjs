// Formal independent suite: state machine transitions, deadline folding,
// cross-process shared state dir contention, lock behavior, MCP protocol surface.
import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { startFakeWebhook } from "./harness/fake-webhook.mjs";
import {
  buildServerEnv,
  mkStateDir,
  startServer,
  callOk,
  callErr,
  delegateAndCapture,
  runAnswerCli,
  readJobFile,
} from "./harness/bridge-env.mjs";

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

let seq = 0;
function nextArgs(prompt = "job") {
  seq += 1;
  return { requestId: `req-sm-${seq}-${Math.random().toString(36).slice(2, 8)}`, target: "research", prompt };
}

test("exactly four tools, flat schemas, no additionalProperties", async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["delegate", "result", "status", "wait"]);
  for (const t of tools) {
    assert.equal(t.inputSchema.additionalProperties, false, `${t.name} schema must be closed`);
    for (const [prop, spec] of Object.entries(t.inputSchema.properties ?? {})) {
      assert.notEqual(spec.type, "object", `${t.name}.${prop} must stay flat`);
    }
  }
});

test("unknown tool is a tool-level protocol error, not a crash; stdout stays pure", async () => {
  try {
    await client.callTool("nonexistent_tool", {}, { timeoutMs: 5000 });
    assert.fail("unknown tool must throw at protocol level");
  } catch (e) {
    assert.match(e.message, /no tool named/);
  }
  assert.deepEqual(client.stdoutViolations(), []);
});

test("invalid args: malformed jobId rejected on all job tools", async () => {
  for (const tool of ["status", "wait", "result"]) {
    const err = await callErr(client, tool, { jobId: "job_zzzz" });
    assert.equal(err.code, "invalid_args");
    const err2 = await callErr(client, tool, { jobId: "job_00000000000000000000000000000000" });
    assert.equal(err2.code, "not_found", "well-formed but unknown ids are not_found");
  }
});

test("state progression: submitted/accepted → waiting → completed, monotonic", async () => {
  const { view, post } = await delegateAndCapture(client, fake, nextArgs());
  assert.equal(view.status, "waiting");
  const s1 = await callOk(client, "status", { jobId: view.jobId });
  assert.equal(s1.status, "waiting");
  await runAnswerCli({ jobId: view.jobId, token: post.body.replyToken, body: "done", stateDir });
  const s2 = await callOk(client, "status", { jobId: view.jobId });
  assert.equal(s2.status, "completed");
  const job = readJobFile(stateDir, view.jobId);
  const events = job.history.map((h) => h.event);
  assert.deepEqual(events, ["created", "submit_accepted", "answer_accepted"], "exactly the honest progression");
});

test("unknown resolves on a valid-token answer (cryptographic proof of receipt)", async () => {
  fake.state.mode = "500";
  const view = await callOk(client, "delegate", nextArgs(), { timeoutMs: 30000 });
  assert.equal(view.status, "unknown");
  fake.state.mode = "ok";
  const token = fake.find((r) => r.body && r.body.jobId === view.jobId).body.replyToken;
  const r = await runAnswerCli({ jobId: view.jobId, token, body: "recovered answer", stateDir });
  assert.equal(r.code, 0, "a valid token must settle even an unknown job");
  const s = await callOk(client, "status", { jobId: view.jobId });
  assert.equal(s.status, "completed");
});

test("HTTP 421 is not retried and settles the job as failed", async () => {
  fake.state.mode = "421";
  const before = fake.count();
  try {
    const view = await callOk(client, "delegate", nextArgs());
    assert.equal(view.status, "failed");
    assert.equal(fake.count() - before, 1);
  } finally {
    fake.state.mode = "ok";
  }
});

test("deadline fold: past-deadline job becomes timed_out on read, answer archived not delivered", async () => {
  const { view, post } = await delegateAndCapture(client, fake, nextArgs());
  const file = path.join(stateDir, "jobs", `${view.jobId}.json`);
  const job = JSON.parse(fs.readFileSync(file, "utf8"));
  job.deadlineAt = Date.now() - 500;
  fs.writeFileSync(file, JSON.stringify(job, null, 2));

  const status = await callOk(client, "status", { jobId: view.jobId });
  assert.equal(status.status, "timed_out", "reading must fold an expired deadline deterministically");

  const r = await runAnswerCli({ jobId: view.jobId, token: post.body.replyToken, body: "too late", stateDir });
  assert.equal(r.code, 5);
  const after1 = readJobFile(stateDir, view.jobId);
  assert.equal(after1.status, "timed_out", "terminal state never flips back");
  const result = await callOk(client, "result", { jobId: view.jobId });
  assert.equal(result.content, undefined);
});

test("wait: returns early on completion, bounded when nothing happens", async () => {
  const { view, post } = await delegateAndCapture(client, fake, nextArgs());
  const early = (async () => {
    await new Promise((r) => setTimeout(r, 800));
    await runAnswerCli({ jobId: view.jobId, token: post.body.replyToken, body: "quick", stateDir });
  })();
  const started = Date.now();
  const w = await callOk(client, "wait", { jobId: view.jobId, timeoutMs: 10000 }, { timeoutMs: 15000 });
  await early;
  assert.equal(w.status, "completed");
  assert.equal(w.terminal, true);
  assert.ok(Date.now() - started < 9000, "wait must return as soon as the job settles");

  const { view: view2 } = await delegateAndCapture(client, fake, nextArgs());
  const started2 = Date.now();
  const w2 = await callOk(client, "wait", { jobId: view2.jobId, timeoutMs: 2000 }, { timeoutMs: 8000 });
  assert.equal(w2.waitExpired, true, "a quiet job hits the wait budget, not the job deadline");
  assert.equal(w2.terminal, false);
  assert.ok(Date.now() - started2 < 7000);
});

test("cross-process shared state dir: two servers agree on one job for one requestId", async () => {
  const client2 = await startServer(env);
  try {
    const args = nextArgs("shared-dir contention");
    const [r1, r2] = await Promise.all([
      client.callTool("delegate", args, { timeoutMs: 30000 }).then((x) => JSON.parse(x.content[0].text)),
      client2.callTool("delegate", args, { timeoutMs: 30000 }).then((x) => JSON.parse(x.content[0].text)),
    ]);
    assert.equal(r1.jobId, r2.jobId, "both processes must converge on the same job");
    const posts = fake.count((r) => r.body && r.body.jobId === r1.jobId);
    assert.equal(posts, 1, "exactly one POST across both processes");
  } finally {
    await client2.close();
  }
});

test("cross-process answer visibility: server restarted after the answer still sees completion", async () => {
  const { view, post } = await delegateAndCapture(client, fake, nextArgs());
  await client.close();
  // answer while the server is down — the CLI is independent by design
  const r = await runAnswerCli({ jobId: view.jobId, token: post.body.replyToken, body: "offline answer", stateDir });
  assert.equal(r.code, 0, r.stderr);
  client = await startServer(env);
  const s = await callOk(client, "status", { jobId: view.jobId });
  assert.equal(s.status, "completed");
  const result = await callOk(client, "result", { jobId: view.jobId });
  assert.equal(result.content, "offline answer");
});

test("corrupt job record surfaces as unknown, not a crash", async () => {
  const { view } = await delegateAndCapture(client, fake, nextArgs());
  const file = path.join(stateDir, "jobs", `${view.jobId}.json`);
  fs.writeFileSync(file, "{corrupted json!!!");
  const s = await callOk(client, "status", { jobId: view.jobId });
  assert.equal(s.status, "unknown");
  assert.equal(s.corrupt, true);
});

test("stdout purity across the entire suite run", async () => {
  assert.deepEqual(client.stdoutViolations(), []);
});
