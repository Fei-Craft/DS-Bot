// Regression tests for review findings:
//   1. answer.js redacts configured secrets in invalid-attempt archive previews
//      and enforces 0700 state directory permissions on POSIX.
//   2. Corrupt job records neither crash submitAnswer nor spin-poll wait.
//   3. requestId files/locks are hashed so case-distinct keys and Windows
//      reserved device names (CON.*, NUL.*) never collide or fail.
//   4. config.js redacts longest secrets first and rejects IPv4-compatible /
//      SIIT IPv6 addresses.
//   5. template.js single-quotes PowerShell and POSIX paths safely.
//   6. mcp-stdio.js drains in-flight requests on stdin EOF and resynchronizes
//      after oversized Content-Length or newline-delimited frames.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { startFakeWebhook } from "./harness/fake-webhook.mjs";
import {
  buildServerEnv,
  mkStateDir,
  startServer,
  callOk,
  callErr,
  delegateAndCapture,
  runAnswerCli,
  archiveFiles,
  ANSWER_CLI,
  MIGRATE_OWNER_CLI,
  SERVER_ENTRY,
} from "./harness/bridge-env.mjs";
import { runCli } from "./harness/helpers.mjs";
import { StdioMcpClient } from "./harness/mcp-stdio-client.mjs";
import { loadConfig, redact, validateProductionWebhookUrl } from "../lib/config.js";
import { renderSetupTemplate } from "../lib/template.js";
import { createLedger, sha256hex, withDirLock } from "../lib/ledger.js";
import { createBridge } from "../lib/server-core.js";
import { serveStdio } from "../lib/mcp-stdio.js";
import { PassThrough } from "node:stream";

test("answer.js omits bodyPreview from invalid archive (recording sha256 only) and uses 0700 dirs on POSIX", async () => {
  const fake = await startFakeWebhook();
  const stateDir = mkStateDir();
  const env = buildServerEnv({ harnessUrl: fake.url, stateDir });
  const client = await startServer(env);
  try {
    if (process.platform !== "win32") {
      const mode = fs.statSync(path.join(stateDir, "jobs")).mode & 0o777;
      assert.equal(mode, 0o700, `expected 0700 jobs dir on POSIX, got ${mode.toString(8)}`);
    }
    const { view, post } = await delegateAndCapture(client, fake, {
      requestId: "req-redact-ans-01",
      target: "research",
      prompt: "check answer redaction",
    });
    const secretVal = "test-key-bridgeformal01";
    const misformattedBody = `leaked ${secretVal} and ${fake.url} and ${post.body.replyToken}`;
    const r = await runCli(process.execPath, [ANSWER_CLI, "--state-dir", stateDir], {
      input: `${view.jobId}\nbad\n${misformattedBody}`,
      env,
    });
    assert.equal(r.code, 3, r.stderr);
    const files = archiveFiles(stateDir, view.jobId, "invalid");
    assert.equal(files.length, 1);
    const raw = fs.readFileSync(path.join(stateDir, "archive", files[0]), "utf8");
    const parsed = JSON.parse(raw);
    assert.equal(parsed.bodyPreview, undefined, "invalid archive must omit plaintext bodyPreview by default");
    assert.equal(parsed.sha256, sha256hex(misformattedBody));
    assert.equal(parsed.bytes, Buffer.byteLength(misformattedBody, "utf8"));
    assert.ok(!raw.includes(secretVal), "archive must not contain configured key");
    assert.ok(!raw.includes(fake.url), "archive must not contain configured URL");
    assert.ok(!raw.includes(post.body.replyToken), "archive must never persist real replyToken from misformatted body");
  } finally {
    await client.close();
    await fake.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("corrupt job record: submitAnswer exits 6 without overwriting and wait returns immediately", async () => {
  const fake = await startFakeWebhook();
  const stateDir = mkStateDir();
  const env = buildServerEnv({ harnessUrl: fake.url, stateDir });
  const client = await startServer(env);
  try {
    const { view } = await delegateAndCapture(client, fake, {
      requestId: "req-corrupt-0001",
      target: "research",
      prompt: "will corrupt",
    });
    const jobFile = path.join(stateDir, "jobs", `${view.jobId}.json`);
    const broken = "{not valid json";
    fs.writeFileSync(jobFile, broken, "utf8");

    const r = await runAnswerCli({ jobId: view.jobId, token: "bad", body: "hi", stateDir, env });
    assert.equal(r.code, 6, `corrupt record must exit 6, got ${r.code}: ${r.stderr}`);
    assert.equal(fs.readFileSync(jobFile, "utf8"), broken, "corrupt job file must not be overwritten");

    const t0 = Date.now();
    const w = await callOk(client, "wait", { jobId: view.jobId, timeoutMs: 5000 });
    const elapsed = Date.now() - t0;
    assert.equal(w.corrupt, true);
    assert.equal(w.terminal, false);
    assert.ok(elapsed < 2000, `wait must not spin on corrupt job (took ${elapsed}ms)`);
  } finally {
    await client.close();
    await fake.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("requestId hashing: case-distinct keys and Windows reserved device names stay isolated", async () => {
  const stateDir = mkStateDir();
  const ledger = createLedger({ stateDir });
  await ledger.ensureDirs();
  try {
    for (const id of ["Req-Case-0001", "req-case-0001", "CON.12345678", "NUL.abcdef12"]) {
      await ledger.withRequestLock(id, async (existing, saveRecord) => {
        assert.equal(existing, null, `${id} must not collide with another requestId`);
        await saveRecord({ requestId: id, contentDigest: `d-${id}`, jobId: null, createdAt: Date.now() });
      });
    }
    for (const id of ["Req-Case-0001", "req-case-0001", "CON.12345678", "NUL.abcdef12"]) {
      const rec = await ledger.readRequestRaw(id);
      assert.equal(rec?.requestId, id);
      assert.equal(rec?.contentDigest, `d-${id}`);
    }
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("config.js: longest-first redaction and IPv4-compatible / SIIT IPv6 rejection", () => {
  const cfg = loadConfig({
    DSH_SECRET_GROKBOT_WEBHOOK_URL: "https://hooks.example.com/secret-token-123",
    DSH_SECRET_GROKBOT_WEBHOOK_KEY: "secret-token-123",
  });
  const redacted = redact("failed posting to https://hooks.example.com/secret-token-123 with secret-token-123", cfg);
  assert.equal(redacted, "failed posting to *** with ***");

  for (const url of [
    "https://[::127.0.0.1]/x",
    "https://[::10.0.0.1]/x",
    "https://[::ffff:0:127.0.0.1]/x",
    "https://[::ffff:0:10.0.0.1]/x",
  ]) {
    const r = validateProductionWebhookUrl(url);
    assert.equal(r.ok, false, `${url} must be rejected`);
  }
});

test("template.js: PowerShell and POSIX paths use single-quoting safe against $ and quotes", () => {
  const tricky = "/tmp/o'neil/$HOME/`id`/answer.js";
  const tpl = renderSetupTemplate({ answerCliPath: tricky });
  assert.ok(tpl.includes("| node '/tmp/o''neil/$HOME/`id`/answer.js'"), "PowerShell line must double single quotes");
  assert.ok(tpl.includes("node '/tmp/o'\\''neil/$HOME/`id`/answer.js' < '<PATH-TO-PRIVATE-FRAME>'"), "POSIX line must escape single quotes");
});

test("mcp-stdio: drains in-flight delegate request on stdin EOF before exiting", async () => {
  const fake = await startFakeWebhook();
  fake.state.delayMs = 300;
  const stateDir = mkStateDir();
  const env = buildServerEnv({ harnessUrl: fake.url, stateDir });
  try {
    const child = spawn(process.execPath, [SERVER_ENTRY], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });

    const req1 = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "eof-test", version: "1" } } });
    const req2 = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "delegate", arguments: { requestId: "req-eof-drain-01", target: "research", prompt: "drain me" } } });
    child.stdin.write(`${req1}\n${req2}\n`);
    child.stdin.end();

    const code = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(code, 0);
    const msgs = stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const res2 = msgs.find((m) => m.id === 2);
    assert.ok(res2, `expected response for in-flight id=2 before exit, got ${stdout}`);
    const parsed = JSON.parse(res2.result.content[0].text);
    assert.equal(parsed.status, "waiting");
  } finally {
    await fake.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("mcp-stdio: oversized Content-Length frame returns -32600 and stays synchronized", async () => {
  const fake = await startFakeWebhook();
  const stateDir = mkStateDir();
  const env = buildServerEnv({ harnessUrl: fake.url, stateDir });
  try {
    const child = spawn(process.execPath, [SERVER_ENTRY], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdoutBuf = Buffer.alloc(0);
    child.stdout.on("data", (d) => { stdoutBuf = Buffer.concat([stdoutBuf, d]); });

    const frame = (obj) => {
      const text = JSON.stringify(obj);
      return `Content-Length: ${Buffer.byteLength(text, "utf8")}\r\n\r\n${text}`;
    };

    const bigLen = 4 * 1024 * 1024 + 64;
    const bigHeader = `Content-Length: ${bigLen}\r\n\r\n`;
    const bigBody = Buffer.alloc(bigLen, 0x20);
    const ping = frame({ jsonrpc: "2.0", id: 42, method: "ping" });

    child.stdin.write(bigHeader);
    child.stdin.write(bigBody);
    child.stdin.write(ping);
    child.stdin.end();

    const code = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(code, 0);

    const out = stdoutBuf.toString("utf8");
    assert.ok(out.includes('"-32600"') || out.includes('"code":-32600'), `expected -32600 error, got ${out}`);
    assert.ok(out.includes('"id":42'), `expected subsequent ping id=42 response after oversized frame, got ${out}`);
  } finally {
    await fake.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("corrupt requestId idempotency record refuses to re-POST to webhook", async () => {
  const fake = await startFakeWebhook();
  const stateDir = mkStateDir();
  const client = await startServer(buildServerEnv({ harnessUrl: fake.url, stateDir }));
  try {
    const reqId = "req_corrupt_dedupe_01";
    await callOk(client, "delegate", { requestId: reqId, target: "t", prompt: "hello" });
    assert.equal(fake.count(), 1);

    const reqFiles = fs.readdirSync(path.join(stateDir, "requests")).filter((f) => f.endsWith(".json"));
    assert.equal(reqFiles.length, 1);
    fs.writeFileSync(path.join(stateDir, "requests", reqFiles[0]), "{truncated", "utf8");

    const r2 = await client.callTool("delegate", { requestId: reqId, target: "t", prompt: "hello" });
    assert.equal(r2.isError, true);
    assert.match(JSON.stringify(r2), /ledger_corrupt/i);
    assert.equal(fake.count(), 1, "corrupt idempotency record must never trigger a duplicate POST");
  } finally {
    await client.close();
    await fake.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// Obtain a real PID that has already exited so PID-liveness checks see ESRCH
// deterministically across macOS, Linux, and Windows.
function getDeadPid() {
  const res = spawnSync(process.execPath, ["-e", ""]);
  assert.ok(typeof res.pid === "number" && res.pid > 0, "expected a numeric child pid");
  return res.pid;
}

// ---------- P1: stale lock generation race & atomic requestId arbitration ----------

test("withDirLock: stale lock reclaim cannot delete a newly-acquired live lock", async () => {
  const stateDir = mkStateDir();
  const lockDir = path.join(stateDir, "race.lock");
  try {
    // Simulate a crashed holder's stale lock dir (with an old owner file for a dead PID).
    const deadPid = getDeadPid();
    fs.mkdirSync(lockDir, { recursive: true });
    const staleOwner = path.join(lockDir, "owner-crashed0001");
    fs.writeFileSync(staleOwner, `${JSON.stringify({ pid: deadPid, host: os.hostname() })}\n`, "utf8");
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(staleOwner, oldTime, oldTime);
    fs.utimesSync(lockDir, oldTime, oldTime);

    let active = 0;
    let maxActive = 0;
    const events = [];

    let w1AtReclaim;
    const w1ReachedReclaim = new Promise((resolve) => { w1AtReclaim = resolve; });
    let resumeW1;
    const w1Gate = new Promise((resolve) => { resumeW1 = resolve; });

    let w2Entered;
    const w2InSection = new Promise((resolve) => { w2Entered = resolve; });
    let releaseW2;
    const w2Hold = new Promise((resolve) => { releaseW2 = resolve; });

    // Waiter 1 observes the stale lock and pauses right before stale cleanup.
    const p1 = withDirLock(lockDir, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      events.push("w1:enter");
      await new Promise((r) => setTimeout(r, 20));
      events.push("w1:exit");
      active -= 1;
    }, {
      staleMs: 1000,
      retryMs: 15,
      waitMs: 5000,
      onBeforeStaleReclaim: async () => {
        w1AtReclaim();
        await w1Gate;
      },
    });

    await w1ReachedReclaim;

    // Waiter 2 reclaims the stale lock first and holds the live lock.
    let w2OwnerFiles = [];
    const p2 = withDirLock(lockDir, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      events.push("w2:enter");
      w2OwnerFiles = fs.readdirSync(lockDir);
      w2Entered();
      await w2Hold;
      // Waiter 1 has already resumed and retried; Waiter 2's live owner file must still be intact.
      assert.deepEqual(fs.readdirSync(lockDir), w2OwnerFiles, "waiter 1 must not delete waiter 2's live lock");
      events.push("w2:exit");
      active -= 1;
    }, { staleMs: 1000, retryMs: 15, waitMs: 5000 });

    await w2InSection;
    assert.equal(w2OwnerFiles.length, 1);
    assert.match(w2OwnerFiles[0], /^owner-/);
    assert.notEqual(w2OwnerFiles[0], "owner-crashed0001");

    // Resume Waiter 1 while Waiter 2 still holds the live lock.
    resumeW1();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(maxActive, 1, "waiter 1 must not enter critical section while waiter 2 holds lock");

    releaseW2();
    await Promise.all([p1, p2]);

    assert.equal(maxActive, 1);
    assert.deepEqual(events, ["w2:enter", "w2:exit", "w1:enter", "w1:exit"]);
    assert.equal(fs.existsSync(lockDir), false, "lock directory must be cleaned up after release");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("delegate: stale requestId lock reclaim race never double-reserves or double-POSTs", async () => {
  const stateDir = mkStateDir();
  const cfg = loadConfig({
    GROKBOT_BRIDGE_TEST_MODE: "1",
    GROKBOT_BRIDGE_TEST_HARNESS_URL: "http://127.0.0.1:18080/hooks/test",
    GROKBOT_BRIDGE_TEST_KEY: "test-key-stalerace01",
    GROKBOT_BRIDGE_STATE_DIR: stateDir,
  });

  try {
    const reqId = "req-stale-race-0001";
    const reqHash = sha256hex(reqId);
    const reqLockDir = path.join(stateDir, "requests", `${reqHash}.lock`);
    const deadPid = getDeadPid();
    fs.mkdirSync(reqLockDir, { recursive: true });
    const staleOwner = path.join(reqLockDir, "owner-deadproc01");
    fs.writeFileSync(staleOwner, `${JSON.stringify({ pid: deadPid, host: os.hostname() })}\n`, "utf8");
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(staleOwner, oldTime, oldTime);
    fs.utimesSync(reqLockDir, oldTime, oldTime);

    let postCount = 0;
    const postedJobIds = [];
    const fetchImpl = async (_url, init) => {
      postCount += 1;
      postedJobIds.push(JSON.parse(await new Response(init.body).text()).jobId);
      return new Response('{"success":true}', { status: 200, headers: { "content-type": "application/json" } });
    };

    let b1AtReclaim;
    const b1Reached = new Promise((resolve) => { b1AtReclaim = resolve; });
    let releaseB1;
    const b1Gate = new Promise((resolve) => { releaseB1 = resolve; });

    const ledger1 = createLedger({
      stateDir,
      redact: (t) => redact(t, cfg),
      lockOptions: {
        staleMs: 1000,
        retryMs: 15,
        onBeforeStaleReclaim: async () => {
          b1AtReclaim();
          await b1Gate;
        },
      },
    });
    const ledger2 = createLedger({
      stateDir,
      redact: (t) => redact(t, cfg),
      lockOptions: { staleMs: 1000, retryMs: 15 },
    });
    await ledger1.ensureDirs();

    const bridge1 = createBridge({ config: cfg, ledger: ledger1, fetchImpl });
    const bridge2 = createBridge({ config: cfg, ledger: ledger2, fetchImpl });
    const args = { requestId: reqId, target: "research", prompt: "exactly once across stale lock" };

    const d1 = bridge1.callTool("delegate", args);
    await b1Reached;

    // Bridge 2 reclaims the stale lock first, reserves the job, and POSTs once.
    const r2 = await bridge2.callTool("delegate", args);
    assert.equal(r2.deduplicated, false);
    assert.equal(postCount, 1);

    // Bridge 1 resumes its stale cleanup attempt — must NOT break locks or re-POST.
    releaseB1();
    const r1 = await d1;

    assert.equal(postCount, 1, "stale lock race must produce exactly one webhook POST");
    assert.equal(postedJobIds.length, 1);
    assert.equal(r1.jobId, r2.jobId, "both callers must converge on the same jobId");
    assert.equal(r1.deduplicated, true, "second caller must deduplicate onto the winner's job");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("delegate: atomic compare-and-create on requests/<sha>.json arbitrates even if lock is bypassed", async () => {
  const stateDir = mkStateDir();
  const cfg = loadConfig({
    GROKBOT_BRIDGE_TEST_MODE: "1",
    GROKBOT_BRIDGE_TEST_HARNESS_URL: "http://127.0.0.1:18080/hooks/test",
    GROKBOT_BRIDGE_TEST_KEY: "test-key-wxarbitr01",
    GROKBOT_BRIDGE_STATE_DIR: stateDir,
  });

  try {
    const ledger = createLedger({ stateDir, redact: (t) => redact(t, cfg) });
    await ledger.ensureDirs();

    let postCount = 0;
    const fetchImpl = async () => {
      postCount += 1;
      return new Response('{"success":true}', { status: 200 });
    };

    const reqId = "req-wx-arbitrate-01";
    const args = { requestId: reqId, target: "research", prompt: "compare and create" };

    // Simulate worst-case concurrent entry past the mutex: caller A and caller B
    // both observe existing === null, then both invoke saveRecord concurrently.
    const racingLedger = {
      ...ledger,
      withRequestLock: async (id, fn) => {
        return ledger.withRequestLock(id, async (existing, saveRecord) => {
          // Force existing=null for the second caller to exercise exclusive saveRecord arbitration directly.
          return fn(existing, saveRecord);
        });
      },
    };

    const bridgeWinner = createBridge({ config: cfg, ledger: racingLedger, fetchImpl });
    const winner = await bridgeWinner.callTool("delegate", args);
    assert.equal(winner.deduplicated, false);
    assert.equal(postCount, 1);

    // Now simulate a caller that saw existing === null before the winner wrote
    // requests/<sha>.json, then calls saveRecord after the winner already won.
    const staleReaderLedger = {
      ...ledger,
      withRequestLock: async (id, fn) => {
        return ledger.withRequestLock(id, async (_existing, saveRecord) => {
          return fn(null, saveRecord);
        });
      },
    };
    const bridgeLoser = createBridge({ config: cfg, ledger: staleReaderLedger, fetchImpl });
    const loser = await bridgeLoser.callTool("delegate", args);

    assert.equal(postCount, 1, "loser of exclusive request file creation must never POST");
    assert.equal(loser.jobId, winner.jobId);
    assert.equal(loser.deduplicated, true);
    const jobsOnDisk = fs.readdirSync(path.join(stateDir, "jobs")).filter((f) => f.endsWith(".json"));
    assert.equal(jobsOnDisk.length, 1, "loser must discard its unpublished job record");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("stale jobs lock and orphan lock reclaim safely without deleting live locks", async () => {
  const stateDir = mkStateDir();
  const ledger = createLedger({ stateDir, lockOptions: { staleMs: 1000, retryMs: 15 } });
  await ledger.ensureDirs();
  try {
    const deadPid = getDeadPid();
    const jobId = "job_11112222333344445555666677778888";
    const jobLockDir = path.join(stateDir, "jobs", `${jobId}.lock`);
    fs.mkdirSync(jobLockDir, { recursive: true });
    const staleJobOwner = path.join(jobLockDir, "owner-stalejob1");
    fs.writeFileSync(staleJobOwner, `${JSON.stringify({ pid: deadPid, host: os.hostname() })}\n`, "utf8");
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(staleJobOwner, oldTime, oldTime);

    await ledger.createJob({
      jobId,
      target: "research",
      prompt: "stale job lock test",
      tokenHash: sha256hex("tok-1"),
      deadlineAt: Date.now() + 60_000,
      requestId: "req-stale-job-0001",
    });
    assert.equal((await ledger.getJob(jobId))?.status, "submitted");

    const orphanLockDir = path.join(stateDir, "archive", ".orphan.lock");
    fs.mkdirSync(orphanLockDir, { recursive: true });
    const staleOrphanOwner = path.join(orphanLockDir, "owner-staleorphan1");
    fs.writeFileSync(staleOrphanOwner, `${JSON.stringify({ pid: deadPid, host: os.hostname() })}\n`, "utf8");
    fs.utimesSync(staleOrphanOwner, oldTime, oldTime);

    const res = await ledger.submitAnswer({
      jobId: "job_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      providedTokenHash: sha256hex("nope"),
      body: "orphan after stale lock",
      mode: "success",
    });
    assert.equal(res.disposition, "missing");
    assert.equal(res.orphanArchived, true);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// ---------- P2: detectFraming() split at byte 14 / whitespace / Content-Type ----------

test("mcp-stdio: detectFraming handles Content-Length split at exact byte 14, spaces before colon, and leading Content-Type", async () => {
  const runSplitCase = async (chunks) => {
    const input = new PassThrough();
    const output = new PassThrough();
    let outText = "";
    output.on("data", (d) => { outText += d.toString("utf8"); });
    let parseErrors = 0;

    const stdio = serveStdio({
      input,
      output,
      onParseError: () => { parseErrors += 1; },
      handleRequest: async (msg) => {
        if (msg.method === "ping") return { pong: true };
        return undefined;
      },
    });

    for (const chunk of chunks) {
      input.write(chunk);
      await new Promise((r) => setTimeout(r, 10));
    }
    input.end();
    await stdio.done;
    return { outText, parseErrors };
  };

  const pingBody = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" });
  const pingLen = Buffer.byteLength(pingBody, "utf8");

  // Case 1: Split right after exact 14-byte "Content-Length"
  const c1 = await runSplitCase(["Content-Length", `: ${pingLen}\r\n\r\n${pingBody}`]);
  assert.equal(c1.parseErrors, 0, `byte-14 split caused parse error: ${c1.outText}`);
  assert.match(c1.outText, /^Content-Length: \d+\r\n\r\n/);
  assert.ok(c1.outText.includes('"pong":true'));

  // Case 2: Split after "Content-Length   " (optional horizontal whitespace before ':')
  const c2 = await runSplitCase(["Content-Length   ", `: ${pingLen}\r\n\r\n${pingBody}`]);
  assert.equal(c2.parseErrors, 0, `whitespace-before-colon split caused parse error: ${c2.outText}`);
  assert.match(c2.outText, /^Content-Length: \d+\r\n\r\n/);
  assert.ok(c2.outText.includes('"pong":true'));

  // Case 3: Leading Content-Type header split at byte 12 before Content-Length
  const c3 = await runSplitCase([
    "Content-Type",
    `: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${pingLen}\r\n\r\n${pingBody}`,
  ]);
  assert.equal(c3.parseErrors, 0, `Content-Type header caused parse error: ${c3.outText}`);
  assert.match(c3.outText, /^Content-Length: \d+\r\n\r\n/);
  assert.ok(c3.outText.includes('"pong":true'));

  // Case 4: Malformed "Content-Length\n" (no colon) still reports -32700 parse error
  const c4 = await runSplitCase(["Content-Length\n"]);
  assert.equal(c4.parseErrors, 1);
  assert.ok(c4.outText.includes("-32700"));
});

// ---------- P2: in-flight wait() aborts immediately on stdin EOF & notifications/cancelled ----------

test("wait: aborts immediately on stdin EOF without lingering for the full wait budget", async () => {
  const fake = await startFakeWebhook();
  const stateDir = mkStateDir();
  const env = buildServerEnv({ harnessUrl: fake.url, stateDir });
  try {
    const child = spawn(process.execPath, [SERVER_ENTRY], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });

    const waitForLine = (pred) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for stdout line; got: ${stdout}`)), 5000);
      const check = () => {
        for (const line of stdout.split("\n")) {
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line);
            if (pred(msg)) {
              clearTimeout(timer);
              child.stdout.off("data", check);
              resolve(msg);
              return;
            }
          } catch { /* partial */ }
        }
      };
      child.stdout.on("data", check);
      check();
    });

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "wait-eof", version: "1" } } })}\n`);
    await waitForLine((m) => m.id === 1);

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "delegate", arguments: { requestId: "req-wait-eof-0001", target: "research", prompt: "stay pending" } } })}\n`);
    const delRes = await waitForLine((m) => m.id === 2);
    const { jobId } = JSON.parse(delRes.result.content[0].text);

    // Start a 15-minute wait, then close stdin shortly after.
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "wait", arguments: { jobId, timeoutMs: 900000 } } })}\n`);
    await new Promise((r) => setTimeout(r, 100));

    const t0 = Date.now();
    child.stdin.end();
    const code = await new Promise((resolve) => child.on("close", resolve));
    const elapsed = Date.now() - t0;

    assert.equal(code, 0, `expected clean exit 0 on stdin EOF, got ${code}; stderr=${stderr}`);
    assert.ok(elapsed < 2000, `in-flight wait must exit immediately on stdin EOF (took ${elapsed}ms)`);
  } finally {
    await fake.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("wait: aborts immediately on notifications/cancelled while keeping session responsive", async () => {
  const fake = await startFakeWebhook();
  const stateDir = mkStateDir();
  const env = buildServerEnv({ harnessUrl: fake.url, stateDir });
  try {
    const child = spawn(process.execPath, [SERVER_ENTRY], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });

    const waitForLine = (pred) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for stdout line; got: ${stdout}`)), 5000);
      const check = () => {
        for (const line of stdout.split("\n")) {
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line);
            if (pred(msg)) {
              clearTimeout(timer);
              child.stdout.off("data", check);
              resolve(msg);
              return;
            }
          } catch { /* partial */ }
        }
      };
      child.stdout.on("data", check);
      check();
    });

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "wait-cancel", version: "1" } } })}\n`);
    await waitForLine((m) => m.id === 1);

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "delegate", arguments: { requestId: "req-wait-cancel-01", target: "research", prompt: "cancel me" } } })}\n`);
    const delRes = await waitForLine((m) => m.id === 2);
    const { jobId } = JSON.parse(delRes.result.content[0].text);

    // Start a 15-minute wait (id=77), then cancel it with notifications/cancelled.
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 77, method: "tools/call", params: { name: "wait", arguments: { jobId, timeoutMs: 900000 } } })}\n`);
    await new Promise((r) => setTimeout(r, 100));

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 77, reason: "caller cancelled" } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 78, method: "ping" })}\n`);

    const pingRes = await waitForLine((m) => m.id === 78);
    assert.deepEqual(pingRes.result, {});

    const t0 = Date.now();
    child.stdin.end();
    const code = await new Promise((resolve) => child.on("close", resolve));
    const elapsed = Date.now() - t0;

    assert.equal(code, 0);
    assert.ok(elapsed < 2000, `server must exit immediately after cancelled wait (took ${elapsed}ms)`);
    const lines = stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(lines.find((m) => m.id === 77), undefined, "cancelled request must not emit a response");
  } finally {
    await fake.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("bridge.callTool('wait', ..., { signal }): rejects immediately with code=cancelled on AbortSignal", async () => {
  const stateDir = mkStateDir();
  const cfg = loadConfig({
    GROKBOT_BRIDGE_TEST_MODE: "1",
    GROKBOT_BRIDGE_TEST_HARNESS_URL: "http://127.0.0.1:18080/hooks/test",
    GROKBOT_BRIDGE_TEST_KEY: "test-key-waitabort01",
    GROKBOT_BRIDGE_STATE_DIR: stateDir,
  });
  try {
    const ledger = createLedger({ stateDir, redact: (t) => redact(t, cfg) });
    await ledger.ensureDirs();
    const bridge = createBridge({
      config: cfg,
      ledger,
      fetchImpl: async () => new Response('{"success":true}', { status: 200 }),
    });
    const job = await bridge.callTool("delegate", {
      requestId: "req-wait-signal-01",
      target: "research",
      prompt: "abort directly",
    });

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 60);
    const t0 = Date.now();
    await assert.rejects(
      () => bridge.callTool("wait", { jobId: job.jobId, timeoutMs: 900000 }, { signal: ac.signal }),
      (err) => err?.code === "cancelled",
    );
    assert.ok(Date.now() - t0 < 1000, "wait must abort promptly when signal fires");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// ---------- Round 2 P1: PID liveness + lock fencing + exclusive answers ----------

test("withDirLock: never steals a stale-mtime lock owned by a still-alive PID, but reclaims a dead PID", async () => {
  const stateDir = mkStateDir();
  const lockDir = path.join(stateDir, "live-pid.lock");
  try {
    fs.mkdirSync(lockDir, { recursive: true });
    const aliveOwner = path.join(lockDir, "owner-alive0001");
    fs.writeFileSync(
      aliveOwner,
      `${JSON.stringify({ pid: process.pid, host: os.hostname(), gen: "alive0001", acquiredAt: Date.now() - 60_000 })}\n`,
      "utf8",
    );
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(aliveOwner, oldTime, oldTime);
    fs.utimesSync(lockDir, oldTime, oldTime);

    // Must refuse to steal the lock while process.pid is alive.
    await assert.rejects(
      () => withDirLock(lockDir, async () => {}, { staleMs: 100, retryMs: 15, waitMs: 220 }),
      (err) => err?.code === "lock_timeout",
    );
    assert.equal(fs.existsSync(aliveOwner), true, "alive holder's owner file must remain untouched");

    // Once the owner belongs to a genuinely dead PID and mtime is stale, reclaim succeeds cleanly.
    const deadPid = getDeadPid();
    fs.writeFileSync(
      aliveOwner,
      `${JSON.stringify({ pid: deadPid, host: os.hostname(), gen: "alive0001", acquiredAt: Date.now() - 60_000 })}\n`,
      "utf8",
    );
    fs.utimesSync(aliveOwner, oldTime, oldTime);

    let entered = false;
    await withDirLock(lockDir, async (lock) => {
      entered = true;
      assert.equal(lock.isHeld(), true);
      // Verify fencing: if our owner file is externally removed, assertHeld() fails closed.
      fs.unlinkSync(lock.ownerPath);
      assert.equal(lock.isHeld(), false);
      assert.throws(() => lock.assertHeld(), (err) => err?.code === "lock_lost");
    }, { staleMs: 100, retryMs: 15, waitMs: 2000 });
    assert.equal(entered, true);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("answers/<jobId>.txt is first-write-wins at OS level and cannot be overwritten even if job state is rewound", async () => {
  const stateDir = mkStateDir();
  const ledger = createLedger({ stateDir });
  await ledger.ensureDirs();
  try {
    const jobId = "job_22223333444455556666777788889999";
    const tokenHash = sha256hex("tok-first-wins");
    await ledger.createJob({
      jobId,
      target: "research",
      prompt: "first answer wins",
      tokenHash,
      deadlineAt: Date.now() + 60_000,
      requestId: "req-first-wins-0001",
    });
    await ledger.settleSubmission(jobId, { outcome: "accepted", status: 200 });

    const first = await ledger.submitAnswer({ jobId, providedTokenHash: tokenHash, body: "FIRST_ANSWER_CANONICAL", mode: "success" });
    assert.equal(first.disposition, "accepted");

    // Even if a stale snapshot somehow rewound jobs/<jobId>.json back to waiting,
    // exclusive answer creation prevents overwriting answers/<jobId>.txt.
    const jobFile = path.join(stateDir, "jobs", `${jobId}.json`);
    const rewound = JSON.parse(fs.readFileSync(jobFile, "utf8"));
    rewound.status = "waiting";
    delete rewound.finishedAt;
    fs.writeFileSync(jobFile, JSON.stringify(rewound, null, 2), "utf8");

    const second = await ledger.submitAnswer({ jobId, providedTokenHash: tokenHash, body: "SECOND_OVERWRITE_ATTEMPT", mode: "success" });
    assert.equal(second.disposition, "late");
    assert.equal(await ledger.readAnswer(jobId), "FIRST_ANSWER_CANONICAL", "existing answer file must never be overwritten");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// ---------- Round 2 P2: settleSubmission folds already-expired jobs to timed_out ----------

test("settleSubmission: folds an already-expired job directly to timed_out on accepted/uncertain, keeps rejected as failed", async () => {
  const stateDir = mkStateDir();
  const ledger = createLedger({ stateDir });
  await ledger.ensureDirs();
  try {
    const pastDeadline = Date.now() - 1000;

    const jobAccepted = "job_33334444555566667777888899990001";
    await ledger.createJob({
      jobId: jobAccepted,
      target: "research",
      prompt: "expired before 200",
      tokenHash: sha256hex("t1"),
      deadlineAt: pastDeadline,
      requestId: "req-exp-settle-001",
    });
    const settled1 = await ledger.settleSubmission(jobAccepted, { outcome: "accepted", status: 200 });
    assert.equal(settled1.status, "timed_out");
    assert.equal(typeof settled1.finishedAt, "number");
    assert.deepEqual(settled1.history.map((h) => h.event), ["created", "submit_accepted", "deadline_passed"]);

    const jobUncertain = "job_33334444555566667777888899990002";
    await ledger.createJob({
      jobId: jobUncertain,
      target: "research",
      prompt: "expired before 500",
      tokenHash: sha256hex("t2"),
      deadlineAt: pastDeadline,
      requestId: "req-exp-settle-002",
    });
    const settled2 = await ledger.settleSubmission(jobUncertain, { outcome: "uncertain", status: 500 });
    assert.equal(settled2.status, "timed_out");
    assert.equal(typeof settled2.finishedAt, "number");

    const jobRejected = "job_33334444555566667777888899990003";
    await ledger.createJob({
      jobId: jobRejected,
      target: "research",
      prompt: "expired before 400",
      tokenHash: sha256hex("t3"),
      deadlineAt: pastDeadline,
      requestId: "req-exp-settle-003",
    });
    const settled3 = await ledger.settleSubmission(jobRejected, { outcome: "rejected", status: 400 });
    assert.equal(settled3.status, "failed");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// ---------- Round 2 P2: delegate() honors MCP cancellation / AbortSignal ----------

test("delegate: honors AbortSignal before POST (zero side effects) and mid-POST (settles as unknown)", async () => {
  const stateDir = mkStateDir();
  const cfg = loadConfig({
    GROKBOT_BRIDGE_TEST_MODE: "1",
    GROKBOT_BRIDGE_TEST_HARNESS_URL: "http://127.0.0.1:18080/hooks/test",
    GROKBOT_BRIDGE_TEST_KEY: "test-key-delcancel01",
    GROKBOT_BRIDGE_STATE_DIR: stateDir,
  });
  try {
    const ledger = createLedger({ stateDir, redact: (t) => redact(t, cfg) });
    await ledger.ensureDirs();

    let postCount = 0;
    const midAbort = new AbortController();
    let t0;
    const bridge = createBridge({
      config: cfg,
      ledger,
      fetchImpl: async (_url, init) => {
        postCount += 1;
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            const e = new Error("aborted");
            e.name = "AbortError";
            reject(e);
          }, { once: true });
          t0 = Date.now();
          midAbort.abort();
        });
      },
    });

    // 1. Pre-aborted signal: must reject with code=cancelled and make zero POSTs.
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () => bridge.callTool("delegate", {
        requestId: "req-del-preabort-01",
        target: "research",
        prompt: "never send",
      }, { signal: preAborted.signal }),
      (err) => err?.code === "cancelled",
    );
    assert.equal(postCount, 0, "pre-cancelled delegate must never POST");
    assert.equal(await ledger.readRequestRaw("req-del-preabort-01"), null, "pre-cancelled delegate must leave no request record");

    // 2. Mid-POST abort: fetch aborts promptly and job settles to unknown on disk.
    let caught = null;
    try {
      await bridge.callTool("delegate", {
        requestId: "req-del-midabort-01",
        target: "research",
        prompt: "cancel mid-flight",
      }, { signal: midAbort.signal });
      assert.fail("expected mid-POST cancel to reject");
    } catch (err) {
      caught = err;
    }
    assert.equal(caught?.code, "cancelled");
    assert.ok(Date.now() - t0 < 2000, "mid-POST cancellation must abort fetch promptly");
    assert.equal(postCount, 1);
    const rec = await ledger.readRequestRaw("req-del-midabort-01");
    assert.ok(rec?.jobId);
    const job = await ledger.getJob(rec.jobId);
    assert.equal(job.status, "unknown", "mid-POST cancelled job must settle to unknown");
    assert.match(job.submitAmbiguity ?? "", /cancelled/i);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("delegate: MCP notifications/cancelled aborts hanging POST promptly and settles job as unknown", async () => {
  const fake = await startFakeWebhook();
  fake.state.mode = "slow";
  const stateDir = mkStateDir();
  const env = buildServerEnv({ harnessUrl: fake.url, stateDir });
  try {
    const child = spawn(process.execPath, [SERVER_ENTRY], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });

    const waitForLine = (pred) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for stdout line; got: ${stdout}`)), 5000);
      const check = () => {
        for (const line of stdout.split("\n")) {
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line);
            if (pred(msg)) {
              clearTimeout(timer);
              child.stdout.off("data", check);
              resolve(msg);
              return;
            }
          } catch { /* partial */ }
        }
      };
      child.stdout.on("data", check);
      check();
    });

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "del-cancel", version: "1" } } })}\n`);
    await waitForLine((m) => m.id === 1);

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 88, method: "tools/call", params: { name: "delegate", arguments: { requestId: "req-mcp-delcancel-1", target: "research", prompt: "hanging post" } } })}\n`);
    const post = await fake.waitFor((r) => r.body?.prompt === "hanging post", 5000);

    const t0 = Date.now();
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 88, reason: "user aborted" } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 89, method: "ping" })}\n`);
    const pingRes = await waitForLine((m) => m.id === 89);
    assert.deepEqual(pingRes.result, {});

    child.stdin.end();
    const code = await new Promise((resolve) => child.on("close", resolve));
    const elapsed = Date.now() - t0;

    assert.equal(code, 0);
    assert.ok(elapsed < 3000, `cancelled delegate must abort promptly instead of waiting 20s timeout (took ${elapsed}ms)`);
    const lines = stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(lines.find((m) => m.id === 88), undefined, "cancelled delegate must not emit a response");

    const jobOnDisk = JSON.parse(fs.readFileSync(path.join(stateDir, "jobs", `${post.body.jobId}.json`), "utf8"));
    assert.equal(jobOnDisk.status, "unknown");
    assert.match(jobOnDisk.submitAmbiguity ?? "", /cancelled/i);
  } finally {
    await fake.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// ---------- Round 3 P1: half-committed answer crash reconciliation ----------

function writeHalfCommittedAnswer(stateDir, jobId, body, mode = "success") {
  const bytes = Buffer.byteLength(body, "utf8");
  fs.writeFileSync(
    path.join(stateDir, "answers", `${jobId}.commit.json`),
    `${JSON.stringify({ jobId, mode, sha256: sha256hex(body), bytes, at: Date.now() }, null, 2)}\n`,
    "utf8",
  );
  fs.writeFileSync(path.join(stateDir, "answers", `${jobId}.txt`), body, "utf8");
}

test("half-committed answers/<jobId>.txt reconciles on retry and on sweepDeadline without losing the result", async () => {
  const stateDir = mkStateDir();
  const cfg = loadConfig({
    GROKBOT_BRIDGE_TEST_MODE: "1",
    GROKBOT_BRIDGE_TEST_HARNESS_URL: "http://127.0.0.1:18080/hooks/test",
    GROKBOT_BRIDGE_TEST_KEY: "test-key-reconcile01",
    GROKBOT_BRIDGE_STATE_DIR: stateDir,
  });
  const ledger = createLedger({ stateDir, redact: (t) => redact(t, cfg) });
  await ledger.ensureDirs();
  const bridge = createBridge({ config: cfg, ledger });
  try {
    // Subcase A: crash right after answers/<jobId>.commit.json + .txt are written while jobs/<jobId>.json is still waiting;
    // retrying submitAnswer with the same body & mode reconciles to completed (not late).
    const jobA = "job_44445555666677778888999900001111";
    const tokenHashA = sha256hex("tok-reconcile-a");
    const bodyA = "reconciled canonical answer A";
    await ledger.createJob({
      jobId: jobA,
      target: "research",
      prompt: "half-commit retry",
      tokenHash: tokenHashA,
      deadlineAt: Date.now() + 60_000,
      requestId: "req-halfcommit-a01",
    });
    await ledger.settleSubmission(jobA, { outcome: "accepted", status: 200 });
    writeHalfCommittedAnswer(stateDir, jobA, bodyA, "success");

    const retryA = await ledger.submitAnswer({
      jobId: jobA,
      providedTokenHash: tokenHashA,
      body: bodyA,
      mode: "success",
    });
    assert.equal(retryA.disposition, "accepted", "retrying an already-committed answer must reconcile as accepted, not late");
    assert.equal(retryA.job.status, "completed");
    assert.equal(retryA.job.answerBytes, Buffer.byteLength(bodyA, "utf8"));
    assert.equal(await ledger.readAnswer(jobA), bodyA);

    // Subcase B: crash after answers/<jobId>.commit.json + .txt are written, then deadline passes before anyone reads;
    // getJob()/sweepDeadline() must reconcile to completed (NOT timed_out) and result() returns the answer.
    const jobB = "job_44445555666677778888999900002222";
    const bodyB = "reconciled canonical answer B";
    await ledger.createJob({
      jobId: jobB,
      target: "research",
      prompt: "half-commit deadline sweep",
      tokenHash: sha256hex("tok-reconcile-b"),
      deadlineAt: Date.now() - 1000,
      requestId: "req-halfcommit-b01",
    });
    writeHalfCommittedAnswer(stateDir, jobB, bodyB, "success");

    const reconciledB = await ledger.getJob(jobB);
    assert.equal(reconciledB.status, "completed", "sweepDeadline must reconcile an existing committed answer to completed, not timed_out");
    assert.equal(reconciledB.answerBytes, Buffer.byteLength(bodyB, "utf8"));
    const resultB = await bridge.callTool("result", { jobId: jobB });
    assert.equal(resultB.status, "completed");
    assert.equal(resultB.content, bodyB);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// ---------- Round 4 P1: half-committed --failure answers & missing metadata ----------

test("half-committed --failure answer always reconciles to failed across status/wait/result, settle, invalid-token, and conflicting retries", async () => {
  const stateDir = mkStateDir();
  const cfg = loadConfig({
    GROKBOT_BRIDGE_TEST_MODE: "1",
    GROKBOT_BRIDGE_TEST_HARNESS_URL: "http://127.0.0.1:18080/hooks/test",
    GROKBOT_BRIDGE_TEST_KEY: "test-key-failrecon01",
    GROKBOT_BRIDGE_STATE_DIR: stateDir,
  });
  const ledger = createLedger({ stateDir, redact: (t) => redact(t, cfg) });
  await ledger.ensureDirs();
  const bridge = createBridge({ config: cfg, ledger });
  try {
    const failureBody = "routine failed: upstream dependency unavailable";

    // 1. status / wait / result recovery via sweepDeadline
    const job1 = "job_66667777888899990000111122220001";
    await ledger.createJob({
      jobId: job1,
      target: "research",
      prompt: "fail sweep",
      tokenHash: sha256hex("tok-f1"),
      deadlineAt: Date.now() + 60_000,
      requestId: "req-fail-recon-001",
    });
    await ledger.settleSubmission(job1, { outcome: "accepted", status: 200 });
    writeHalfCommittedAnswer(stateDir, job1, failureBody, "failure");

    const s1 = await bridge.callTool("status", { jobId: job1 });
    assert.equal(s1.status, "failed", "half-committed --failure must reconcile to failed, never completed");
    const w1 = await bridge.callTool("wait", { jobId: job1, timeoutMs: 1000 });
    assert.equal(w1.status, "failed");
    assert.equal(w1.terminal, true);
    const r1 = await bridge.callTool("result", { jobId: job1 });
    assert.equal(r1.status, "failed");
    assert.equal(r1.content, failureBody);

    // 2. settleSubmission recovery
    const job2 = "job_66667777888899990000111122220002";
    await ledger.createJob({
      jobId: job2,
      target: "research",
      prompt: "fail settle",
      tokenHash: sha256hex("tok-f2"),
      deadlineAt: Date.now() + 60_000,
      requestId: "req-fail-recon-002",
    });
    writeHalfCommittedAnswer(stateDir, job2, failureBody, "failure");
    const settled2 = await ledger.settleSubmission(job2, { outcome: "accepted", status: 200 });
    assert.equal(settled2.status, "failed", "settleSubmission must reconcile half-committed --failure to failed");

    // 3. Invalid-token probe recovery
    const job3 = "job_66667777888899990000111122220003";
    await ledger.createJob({
      jobId: job3,
      target: "research",
      prompt: "fail invalid token",
      tokenHash: sha256hex("tok-f3"),
      deadlineAt: Date.now() + 60_000,
      requestId: "req-fail-recon-003",
    });
    await ledger.settleSubmission(job3, { outcome: "accepted", status: 200 });
    writeHalfCommittedAnswer(stateDir, job3, failureBody, "failure");
    const invalid3 = await ledger.submitAnswer({
      jobId: job3,
      providedTokenHash: sha256hex("wrong-token"),
      body: "forged",
      mode: "success",
    });
    assert.equal(invalid3.disposition, "invalid");
    assert.equal(invalid3.job.status, "failed", "invalid-token probe must reconcile half-committed --failure to failed");

    // 4. Conflicting-body retry recovery
    const job4 = "job_66667777888899990000111122220004";
    const tok4 = sha256hex("tok-f4");
    await ledger.createJob({
      jobId: job4,
      target: "research",
      prompt: "fail conflicting body",
      tokenHash: tok4,
      deadlineAt: Date.now() + 60_000,
      requestId: "req-fail-recon-004",
    });
    await ledger.settleSubmission(job4, { outcome: "accepted", status: 200 });
    writeHalfCommittedAnswer(stateDir, job4, failureBody, "failure");
    const conflict4 = await ledger.submitAnswer({
      jobId: job4,
      providedTokenHash: tok4,
      body: "different success body",
      mode: "success",
    });
    assert.equal(conflict4.disposition, "late");
    assert.equal(conflict4.job.status, "failed", "conflicting retry must reconcile half-committed --failure to failed");
    assert.equal(await ledger.readAnswer(job4), failureBody);

    // 5. Same body but conflicting mode (committed failure, retried as success)
    const job5 = "job_66667777888899990000111122220005";
    const tok5 = sha256hex("tok-f5");
    await ledger.createJob({
      jobId: job5,
      target: "research",
      prompt: "fail mode conflict",
      tokenHash: tok5,
      deadlineAt: Date.now() + 60_000,
      requestId: "req-fail-recon-005",
    });
    await ledger.settleSubmission(job5, { outcome: "accepted", status: 200 });
    writeHalfCommittedAnswer(stateDir, job5, failureBody, "failure");
    const modeConflict5 = await ledger.submitAnswer({
      jobId: job5,
      providedTokenHash: tok5,
      body: failureBody,
      mode: "success",
    });
    assert.equal(modeConflict5.disposition, "late", "mode mismatch on retry must not be accepted as completed");
    assert.equal(modeConflict5.job.status, "failed");

    // 6. Exact matching --failure retry reconciles as accepted + failed
    const job6 = "job_66667777888899990000111122220006";
    const tok6 = sha256hex("tok-f6");
    await ledger.createJob({
      jobId: job6,
      target: "research",
      prompt: "fail matching retry",
      tokenHash: tok6,
      deadlineAt: Date.now() + 60_000,
      requestId: "req-fail-recon-006",
    });
    await ledger.settleSubmission(job6, { outcome: "accepted", status: 200 });
    writeHalfCommittedAnswer(stateDir, job6, failureBody, "failure");
    const retry6 = await ledger.submitAnswer({
      jobId: job6,
      providedTokenHash: tok6,
      body: failureBody,
      mode: "failure",
    });
    assert.equal(retry6.disposition, "accepted");
    assert.equal(retry6.job.status, "failed");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("half-committed answer with missing or mismatched commit metadata fails conservatively instead of marking completed", async () => {
  const stateDir = mkStateDir();
  const ledger = createLedger({ stateDir });
  await ledger.ensureDirs();
  const bridge = createBridge({ config: loadConfig({ GROKBOT_BRIDGE_STATE_DIR: stateDir }), ledger });
  try {
    // Missing .commit.json (legacy/corrupt half-commit)
    const jobMissing = "job_77778888999900001111222233330001";
    await ledger.createJob({
      jobId: jobMissing,
      target: "research",
      prompt: "missing meta",
      tokenHash: sha256hex("tok-m1"),
      deadlineAt: Date.now() + 60_000,
      requestId: "req-missing-meta-01",
    });
    await ledger.settleSubmission(jobMissing, { outcome: "accepted", status: 200 });
    fs.writeFileSync(path.join(stateDir, "answers", `${jobMissing}.txt`), "orphan text without commit sidecar", "utf8");

    const j1 = await ledger.getJob(jobMissing);
    assert.equal(j1.status, "failed", "missing commit metadata must fail conservatively, never default to completed");
    assert.match(j1.error ?? "", /commit metadata/i);
    assert.equal((await bridge.callTool("result", { jobId: jobMissing })).content, undefined);

    // Mismatched sha256 in .commit.json
    const jobMismatch = "job_77778888999900001111222233330002";
    const tokM2 = sha256hex("tok-m2");
    await ledger.createJob({
      jobId: jobMismatch,
      target: "research",
      prompt: "mismatched meta",
      tokenHash: tokM2,
      deadlineAt: Date.now() + 60_000,
      requestId: "req-mismatch-meta-2",
    });
    await ledger.settleSubmission(jobMismatch, { outcome: "accepted", status: 200 });
    fs.writeFileSync(
      path.join(stateDir, "answers", `${jobMismatch}.commit.json`),
      `${JSON.stringify({ jobId: jobMismatch, mode: "success", sha256: "0".repeat(64), bytes: 4, at: Date.now() })}\n`,
      "utf8",
    );
    fs.writeFileSync(path.join(stateDir, "answers", `${jobMismatch}.txt`), "body", "utf8");

    const resM2 = await ledger.submitAnswer({
      jobId: jobMismatch,
      providedTokenHash: tokM2,
      body: "body",
      mode: "success",
    });
    assert.equal(resM2.disposition, "late");
    assert.equal(resM2.job.status, "failed", "mismatched commit digest must fail conservatively, never mark completed");
    assert.match(resM2.job.error ?? "", /commit metadata/i);
    assert.equal((await bridge.callTool("result", { jobId: jobMismatch })).content, undefined);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// ---------- Round 3 P2: SUBMIT_INTERRUPTED_MS uses immutable createdAt ----------

test("sweepDeadline: invalid answer attempts cannot postpone submitted -> unknown transition", async () => {
  const stateDir = mkStateDir();
  const ledger = createLedger({ stateDir });
  await ledger.ensureDirs();
  try {
    const jobId = "job_55556666777788889999000011112222";
    await ledger.createJob({
      jobId,
      target: "research",
      prompt: "interrupted submit",
      tokenHash: sha256hex("real-tok"),
      deadlineAt: Date.now() + 300_000,
      requestId: "req-interrupted-01",
    });

    // Backdate createdAt > 30s ago (simulating a crashed submit), then fire an
    // invalid answer attempt which updates job.updatedAt to Date.now().
    const jobFile = path.join(stateDir, "jobs", `${jobId}.json`);
    const raw = JSON.parse(fs.readFileSync(jobFile, "utf8"));
    raw.createdAt = Date.now() - 45_000;
    fs.writeFileSync(jobFile, JSON.stringify(raw, null, 2), "utf8");

    const bad = await ledger.submitAnswer({
      jobId,
      providedTokenHash: sha256hex("wrong-tok"),
      body: "forged",
      mode: "success",
    });
    assert.equal(bad.disposition, "invalid");
    assert.equal(bad.job.status, "submitted");

    const swept = await ledger.getJob(jobId);
    assert.equal(swept.status, "unknown", "immutable createdAt > 30s must transition submitted -> unknown even after fresh updatedAt");
    assert.match(swept.submitAmbiguity ?? "", /interrupted/i);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// ---------- Round 3 P2: non-default state-dir propagation in setup-template ----------

test("setup-template: embeds quoted --state-dir when configured via option, CLI flag, or GROKBOT_BRIDGE_STATE_DIR", async () => {
  const tpl = renderSetupTemplate({
    answerCliPath: "/tmp/answer.js",
    stateDir: "/tmp/o'neil/state",
  });
  assert.ok(tpl.includes("| node '/tmp/answer.js' --state-dir '/tmp/o''neil/state'"), "PowerShell line must include quoted --state-dir");
  assert.ok(tpl.includes("node '/tmp/answer.js' --state-dir '/tmp/o'\\''neil/state' < '<PATH-TO-PRIVATE-FRAME>'"), "POSIX line must include quoted --state-dir");

  const setupCli = path.join(path.dirname(ANSWER_CLI), "setup-template.js");
  const customDir = "custom-grok-state-dir";
  const absoluteDir = path.resolve(customDir);
  const rEnv = await runCli(process.execPath, [setupCli], {
    env: { ...process.env, GROKBOT_BRIDGE_STATE_DIR: customDir },
  });
  assert.equal(rEnv.code, 0, rEnv.stderr);
  assert.ok(rEnv.stdout.includes(`--state-dir '${absoluteDir}'`), "setup-template CLI must propagate the absolute GROKBOT_BRIDGE_STATE_DIR");

  const rFlag = await runCli(process.execPath, [setupCli, "--state-dir", customDir], {
    env: { ...process.env, GROKBOT_BRIDGE_STATE_DIR: "" },
  });
  assert.equal(rFlag.code, 0, rFlag.stderr);
  assert.ok(rFlag.stdout.includes(`--state-dir '${absoluteDir}'`), "setup-template CLI must resolve the --state-dir flag");
});

test("setup-template: rejects missing and blank state directories before printing a draft", async () => {
  const setupCli = path.join(path.dirname(ANSWER_CLI), "setup-template.js");
  for (const [args, envValue] of [[[], ""], [["--state-dir", ""], ""], [["--state-dir=  "], "configured-dir"], [[], "  "]]) {
    const result = await runCli(process.execPath, [setupCli, ...args], {
      env: { ...process.env, GROKBOT_BRIDGE_STATE_DIR: envValue },
    });
    assert.equal(result.code, 2, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /--state-dir.*GROKBOT_BRIDGE_STATE_DIR/);
  }
});

test("MCP tools require a state directory explicitly assigned to the Bot", async () => {
  const bridge = createBridge({ config: loadConfig({}), ledger: {} });
  for (const name of ["delegate", "status", "wait", "result"]) {
    await assert.rejects(bridge.callTool(name, {}), { code: "config_invalid", message: /GROKBOT_BRIDGE_STATE_DIR/ });
  }
});

test("MCP initializes without a state directory when HOME cannot contain the default directory", async (t) => {
  const dir = mkStateDir();
  const unusableHome = path.join(dir, "not-a-directory");
  fs.writeFileSync(unusableHome, "");
  const env = buildServerEnv({ extra: { HOME: unusableHome, USERPROFILE: unusableHome } });
  const client = new StdioMcpClient(process.execPath, [SERVER_ENTRY], { env });
  t.after(async () => {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  await client.initialize();
  assert.equal((await client.listTools()).tools.length, 4);
  const result = await callErr(client, "status", {});
  assert.equal(result.code, "config_invalid");
  assert.match(result.error, /GROKBOT_BRIDGE_STATE_DIR/);
});

test("MCP reports an unusable configured state directory as a tool error", async (t) => {
  const dir = mkStateDir();
  const stateDir = path.join(dir, "not-a-directory");
  fs.writeFileSync(stateDir, "");
  const env = buildServerEnv({ stateDir });
  const client = new StdioMcpClient(process.execPath, [SERVER_ENTRY], { env });
  t.after(async () => {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  await client.initialize();
  const result = await callErr(client, "status", {});
  assert.equal(result.code, "state_dir_unavailable");
  assert.match(result.error, /cannot initialize the state directory/);
  assert.deepEqual(await client.request("ping"), {});
});

test("relative state paths give the answer CLI an absolute path across working directories", async () => {
  const home = mkStateDir();
  const stateDir = path.join(home, "bridge-state");
  const routineDir = path.join(home, "routine");
  fs.mkdirSync(routineDir);
  const fake = await startFakeWebhook();
  const relative = path.relative(process.cwd(), stateDir);
  const env = buildServerEnv({ harnessUrl: fake.url, stateDir: relative });
  const client = await startServer(env);
  try {
    const { view, post } = await delegateAndCapture(client, fake, {
      requestId: "req-relative-state",
      target: "research",
      prompt: "resolve the state path",
    });
    assert.ok(view.answerCommand.includes(stateDir));
    const r = await runCli(process.execPath, [ANSWER_CLI, "--state-dir", stateDir], {
      cwd: routineDir,
      input: `${view.jobId}\n${post.body.replyToken}\nanswer from another directory`,
    });
    assert.equal(r.code, 0, r.stderr);
    assert.equal((await callOk(client, "result", { jobId: view.jobId })).content, "answer from another directory");
  } finally {
    await client.close();
    await fake.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("a writer that loses its lock at answer publication cannot archive a late answer", async (t) => {
  const stateDir = mkStateDir();
  const ledger = createLedger({ stateDir });
  await ledger.ensureDirs();
  const jobId = "job_11112222333344445555666677778888";
  const tokenHash = sha256hex("tok-publication-lock-loss");
  await ledger.createJob({ jobId, target: "research", prompt: "race", tokenHash, deadlineAt: Date.now() + 60_000 });
  await ledger.settleSubmission(jobId, { outcome: "accepted", status: 200 });

  const answerFile = path.join(stateDir, "answers", `${jobId}.txt`);
  const jobFile = path.join(stateDir, "jobs", `${jobId}.json`);
  const lockDir = path.join(stateDir, "jobs", `${jobId}.lock`);
  const archiveFile = path.join(stateDir, "archive", `${jobId}-late-1.txt`);
  const link = fs.promises.link;
  const race = t.mock.method(fs.promises, "link", async (from, to) => {
    if (to === answerFile) {
      const [owner] = fs.readdirSync(lockDir);
      fs.unlinkSync(path.join(lockDir, owner));
      fs.writeFileSync(answerFile, "winner");
      const job = JSON.parse(fs.readFileSync(jobFile, "utf8"));
      fs.writeFileSync(jobFile, JSON.stringify({ ...job, status: "completed", revision: job.revision + 1 }));
      fs.writeFileSync(archiveFile, "existing archive");
    }
    return link(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(ledger.submitAnswer({ jobId, providedTokenHash: tokenHash, body: "loser" }), {
      code: "lock_lost",
    });
    assert.equal(fs.readFileSync(archiveFile, "utf8"), "existing archive");
    assert.equal(fs.readFileSync(answerFile, "utf8"), "winner");
  } finally {
    race.mock.restore();
    syncBuiltinESMExports();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("ledger refuses unsupported publication before use and leaves no partial answer", async (t) => {
  const stateDir = mkStateDir();
  const ledger = createLedger({ stateDir });
  const link = fs.promises.link;
  const rejectAnswerLinks = t.mock.method(fs.promises, "link", async (from, to) => {
    if (path.dirname(to) === path.join(stateDir, "answers")) {
      throw Object.assign(new Error("hard links unsupported"), { code: "ENOTSUP" });
    }
    return link(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(ledger.ensureDirs({ verifyPublication: true }), /atomic hard-link publication/);
    assert.deepEqual(fs.readdirSync(path.join(stateDir, "requests")), []);
    assert.deepEqual(fs.readdirSync(path.join(stateDir, "answers")), []);
  } finally {
    rejectAnswerLinks.mock.restore();
    syncBuiltinESMExports();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// ---------- Round 4 P2: MCP initialize protocolVersion negotiation ----------

test("mcp initialize negotiates supported protocolVersion instead of echoing arbitrary client versions", async () => {
  const fake = await startFakeWebhook();
  const stateDir = mkStateDir();
  const env = buildServerEnv({ harnessUrl: fake.url, stateDir });
  try {
    const child = spawn(process.execPath, [SERVER_ENTRY], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });

    const requests = [
      { id: 1, protocolVersion: "2024-11-05" },
      { id: 2, protocolVersion: "2025-03-26" },
      { id: 3, protocolVersion: "2025-06-18" },
      { id: 4, protocolVersion: "2027-01-01" },
      { id: 5, protocolVersion: "not-a-valid-version" },
    ];
    for (const r of requests) {
      child.stdin.write(`${JSON.stringify({
        jsonrpc: "2.0",
        id: r.id,
        method: "initialize",
        params: { protocolVersion: r.protocolVersion, capabilities: {}, clientInfo: { name: "ver-test", version: "1" } },
      })}\n`);
    }
    child.stdin.end();

    const code = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(code, 0);
    const msgs = stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const byId = (id) => msgs.find((m) => m.id === id)?.result?.protocolVersion;

    assert.equal(byId(1), "2024-11-05");
    assert.equal(byId(2), "2025-03-26");
    assert.equal(byId(3), "2025-06-18");
    assert.equal(byId(4), "2025-06-18", "unsupported future protocolVersion must NOT be echoed verbatim");
    assert.equal(byId(5), "2025-06-18", "junk protocolVersion must fall back to server's latest supported version");
  } finally {
    await fake.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// ---------- Orphan .commit.json recovery, cross-Bot ownerScope, stdio preamble, HTTP 2xx contract ----------

test("orphaned .commit.json: transient unlink EBUSY retries and succeeds; persistent EPERM throws instead of archiving late", async (t) => {
  const stateDir = mkStateDir();
  const ledger = createLedger({ stateDir });
  await ledger.ensureDirs();
  const origUnlink = fs.promises.unlink;
  try {
    // 1. Transient EBUSY on first unlink retries and accepts the on-time answer.
    const jobTransient = "job_aaaa1111222233334444555566660001";
    const tok1 = sha256hex("tok-orphan-transient");
    await ledger.createJob({ jobId: jobTransient, target: "research", prompt: "orphan retry", tokenHash: tok1, deadlineAt: Date.now() + 60_000 });
    await ledger.settleSubmission(jobTransient, { outcome: "accepted", status: 200 });
    const commitPath1 = path.join(stateDir, "answers", `${jobTransient}.commit.json`);
    fs.writeFileSync(commitPath1, '{"stale":true}\n', "utf8");

    let transientFails = 0;
    const mock1 = t.mock.method(fs.promises, "unlink", async (target) => {
      if (target === commitPath1 && transientFails < 2) {
        transientFails += 1;
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      return origUnlink(target);
    });
    syncBuiltinESMExports();
    try {
      const res = await ledger.submitAnswer({ jobId: jobTransient, providedTokenHash: tok1, body: "recovered on time", mode: "success" });
      assert.equal(res.disposition, "accepted");
      assert.equal(res.job.status, "completed");
      assert.equal(transientFails, 2);
      assert.equal(await ledger.readAnswer(jobTransient), "recovered on time");
    } finally {
      mock1.mock.restore();
      syncBuiltinESMExports();
    }

    // 2. Persistent EPERM on unlink throws filesystem error (never archives as late on a waiting job).
    const jobPerm = "job_aaaa1111222233334444555566660002";
    const tok2 = sha256hex("tok-orphan-eperm");
    await ledger.createJob({ jobId: jobPerm, target: "research", prompt: "orphan eperm", tokenHash: tok2, deadlineAt: Date.now() + 60_000 });
    await ledger.settleSubmission(jobPerm, { outcome: "accepted", status: 200 });
    const commitPath2 = path.join(stateDir, "answers", `${jobPerm}.commit.json`);
    fs.writeFileSync(commitPath2, '{"stale":true}\n', "utf8");

    const mock2 = t.mock.method(fs.promises, "unlink", async (target) => {
      if (target === commitPath2) {
        throw Object.assign(new Error("permission denied"), { code: "EPERM" });
      }
      return origUnlink(target);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        ledger.submitAnswer({ jobId: jobPerm, providedTokenHash: tok2, body: "must not be archived late", mode: "success" }),
        { code: "EPERM" },
      );
      const after = await ledger.getJob(jobPerm);
      assert.equal(after.status, "waiting", "job must remain waiting when orphan cleanup fails");
      assert.equal(after.lateAnswers, 0, "on-time answer must never be counted as late");
      assert.deepEqual(archiveFiles(stateDir, jobPerm, "late"), [], "on-time answer must never be archived as late");
    } finally {
      mock2.mock.restore();
      syncBuiltinESMExports();
    }

    // 3. Existing valid .commit.json + .txt is never overwritten by a later writer.
    const jobWinner = "job_aaaa1111222233334444555566660003";
    const tok3 = sha256hex("tok-commit-winner");
    await ledger.createJob({ jobId: jobWinner, target: "research", prompt: "winner sidecar", tokenHash: tok3, deadlineAt: Date.now() + 60_000 });
    await ledger.settleSubmission(jobWinner, { outcome: "accepted", status: 200 });
    const winnerCommit = `${JSON.stringify({ jobId: jobWinner, mode: "failure", sha256: sha256hex("winner failure"), bytes: 14, at: Date.now() }, null, 2)}\n`;
    const commitPath3 = path.join(stateDir, "answers", `${jobWinner}.commit.json`);
    fs.writeFileSync(commitPath3, winnerCommit, "utf8");
    fs.writeFileSync(path.join(stateDir, "answers", `${jobWinner}.txt`), "winner failure", "utf8");
    const loser = await ledger.submitAnswer({ jobId: jobWinner, providedTokenHash: tok3, body: "loser success", mode: "success" });
    assert.equal(loser.disposition, "late");
    assert.equal(loser.job.status, "failed");
    assert.equal(fs.readFileSync(commitPath3, "utf8"), winnerCommit, "winner commit metadata must stay untouched");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("ownerScope isolates jobs and requestIds across different webhook configs sharing a stateDir", async () => {
  const stateDir = mkStateDir();
  const ledger = createLedger({ stateDir });
  await ledger.ensureDirs();
  try {
    let posts = 0;
    const fetchImpl = async () => {
      posts += 1;
      return new Response('{"success":true}', { status: 200 });
    };
    const cfgA = loadConfig({
      DSH_SECRET_GROKBOT_WEBHOOK_URL: "https://hooks.example.com/bot-a",
      DSH_SECRET_GROKBOT_WEBHOOK_KEY: "prod-key-bot-a-secret-01",
      GROKBOT_BRIDGE_STATE_DIR: stateDir,
    });
    const cfgB = loadConfig({
      DSH_SECRET_GROKBOT_WEBHOOK_URL: "https://hooks.example.com/bot-b",
      DSH_SECRET_GROKBOT_WEBHOOK_KEY: "prod-key-bot-b-secret-02",
      GROKBOT_BRIDGE_STATE_DIR: stateDir,
    });
    const bridgeA = createBridge({ config: cfgA, ledger, fetchImpl });
    const bridgeB = createBridge({ config: cfgB, ledger, fetchImpl });

    const args = { requestId: "req-shared-scope-01", target: "research", prompt: "private prompt" };
    const created = await bridgeA.callTool("delegate", args);
    assert.equal(created.status, "waiting");
    assert.equal(posts, 1);
    assert.equal(created.ownerScope, undefined, "ownerScope must not leak on public job surface");

    // Same owner replays cleanly with zero new POST.
    const replayA = await bridgeA.callTool("delegate", args);
    assert.equal(replayA.jobId, created.jobId);
    assert.equal(replayA.deduplicated, true);
    assert.equal(posts, 1);

    // Different owner sharing stateDir gets conflict on same requestId (zero new POST, no jobId leak)
    // and not_found on status/wait/result for Bot A's jobId.
    await assert.rejects(bridgeB.callTool("delegate", args), { code: "conflict" });
    assert.equal(posts, 1);
    for (const tool of ["status", "wait", "result"]) {
      await assert.rejects(bridgeB.callTool(tool, { jobId: created.jobId }), { code: "not_found" });
    }
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("ownerScope survives webhook bearer key rotation and supports stable GROKBOT_BRIDGE_OWNER_ID without exposing jobs to other Bots", async () => {
  // 1. Default scope (no GROKBOT_BRIDGE_OWNER_ID): rotating webhookKey preserves access
  // to saved answers and idempotent requestId replays while keeping other Bots isolated.
  {
    const stateDir = mkStateDir();
    const ledger = createLedger({ stateDir });
    await ledger.ensureDirs();
    try {
      const seenAuth = [];
      let capturedToken = null;
      const fetchImpl = async (_url, init) => {
        seenAuth.push(init?.headers?.authorization ?? init?.headers?.Authorization);
        const parsed = await new Response(init.body).json();
        capturedToken = parsed.replyToken;
        return new Response('{"success":true}', { status: 200 });
      };
      const keyV1 = "prod-key-v1-original-001";
      const keyV2 = "prod-key-v2-rotated-999";
      const cfgV1 = loadConfig({
        DSH_SECRET_GROKBOT_WEBHOOK_URL: "https://hooks.example.com/bot-a",
        DSH_SECRET_GROKBOT_WEBHOOK_KEY: keyV1,
        GROKBOT_BRIDGE_STATE_DIR: stateDir,
      });
      const bridgeV1 = createBridge({ config: cfgV1, ledger, fetchImpl });
      const args1 = { requestId: "req-rotate-key-01", target: "research", prompt: "analyze before rotation" };
      const created = await bridgeV1.callTool("delegate", args1);
      assert.equal(created.status, "waiting");
      assert.equal(seenAuth.length, 1);
      assert.equal(seenAuth[0], `Bearer ${keyV1}`);

      // Routine saves the answer via the answer CLI.
      const ans = await runAnswerCli({ jobId: created.jobId, token: capturedToken, body: "answer survived key rotation", stateDir });
      assert.equal(ans.code, 0, ans.stderr);

      // Same Bot restarts with a rotated webhook key and the same stateDir.
      const cfgV2 = loadConfig({
        DSH_SECRET_GROKBOT_WEBHOOK_URL: "https://hooks.example.com/bot-a",
        DSH_SECRET_GROKBOT_WEBHOOK_KEY: keyV2,
        GROKBOT_BRIDGE_STATE_DIR: stateDir,
      });
      const bridgeV2 = createBridge({ config: cfgV2, ledger, fetchImpl });

      const st = await bridgeV2.callTool("status", { jobId: created.jobId });
      assert.equal(st.status, "completed");
      const waited = await bridgeV2.callTool("wait", { jobId: created.jobId, timeoutMs: 2000 });
      assert.equal(waited.status, "completed");
      const res = await bridgeV2.callTool("result", { jobId: created.jobId });
      assert.equal(res.status, "completed");
      assert.equal(res.content, "answer survived key rotation");

      // Replaying the original requestId succeeds with zero new POSTs; different content still conflicts.
      const replay = await bridgeV2.callTool("delegate", args1);
      assert.equal(replay.jobId, created.jobId);
      assert.equal(replay.deduplicated, true);
      assert.equal(seenAuth.length, 1);
      await assert.rejects(
        bridgeV2.callTool("delegate", { ...args1, prompt: "mutated prompt" }),
        { code: "conflict" },
      );

      // A new delegation uses the rotated bearer key.
      const next = await bridgeV2.callTool("delegate", { requestId: "req-rotate-key-02", target: "research", prompt: "after rotation" });
      assert.equal(next.status, "waiting");
      assert.equal(seenAuth.length, 2);
      assert.equal(seenAuth[1], `Bearer ${keyV2}`);

      // A different Bot pointing at a different routine URL still cannot access Bot A's jobs or requestIds.
      const cfgOther = loadConfig({
        DSH_SECRET_GROKBOT_WEBHOOK_URL: "https://hooks.example.com/bot-b",
        DSH_SECRET_GROKBOT_WEBHOOK_KEY: keyV2,
        GROKBOT_BRIDGE_STATE_DIR: stateDir,
      });
      const bridgeOther = createBridge({ config: cfgOther, ledger, fetchImpl });
      await assert.rejects(bridgeOther.callTool("delegate", args1), { code: "conflict" });
      for (const tool of ["status", "wait", "result"]) {
        await assert.rejects(bridgeOther.callTool(tool, { jobId: created.jobId }), { code: "not_found" });
      }
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }

  // 2. Stable GROKBOT_BRIDGE_OWNER_ID survives rotating BOTH webhookKey AND webhookUrl,
  // while isolating a different Bot even when sharing the same webhook URL and stateDir.
  {
    const stateDir = mkStateDir();
    const ledger = createLedger({ stateDir });
    await ledger.ensureDirs();
    try {
      let posts = 0;
      let capturedToken = null;
      const fetchImpl = async (_url, init) => {
        posts += 1;
        const parsed = await new Response(init.body).json();
        capturedToken = parsed.replyToken;
        return new Response('{"success":true}', { status: 200 });
      };
      const cfgAlpha1 = loadConfig({
        DSH_SECRET_GROKBOT_WEBHOOK_URL: "https://hooks.example.com/shared-gateway/v1",
        DSH_SECRET_GROKBOT_WEBHOOK_KEY: "prod-key-alpha-v1-001",
        GROKBOT_BRIDGE_OWNER_ID: "bot-alpha",
        GROKBOT_BRIDGE_STATE_DIR: stateDir,
      });
      const bridgeAlpha1 = createBridge({ config: cfgAlpha1, ledger, fetchImpl });
      const args = { requestId: "req-owner-id-rot-01", target: "research", prompt: "owned by alpha" };
      const created = await bridgeAlpha1.callTool("delegate", args);
      assert.equal(posts, 1);

      const ans = await runAnswerCli({ jobId: created.jobId, token: capturedToken, body: "alpha secret answer", stateDir });
      assert.equal(ans.code, 0, ans.stderr);

      // Alpha rotates BOTH its webhook URL and bearer key while keeping its stable ownerId.
      const cfgAlpha2 = loadConfig({
        DSH_SECRET_GROKBOT_WEBHOOK_URL: "https://hooks.example.com/shared-gateway/v2",
        DSH_SECRET_GROKBOT_WEBHOOK_KEY: "prod-key-alpha-v2-999",
        GROKBOT_BRIDGE_OWNER_ID: "bot-alpha",
        GROKBOT_BRIDGE_STATE_DIR: stateDir,
      });
      const bridgeAlpha2 = createBridge({ config: cfgAlpha2, ledger, fetchImpl });
      const res = await bridgeAlpha2.callTool("result", { jobId: created.jobId });
      assert.equal(res.content, "alpha secret answer");
      const replay = await bridgeAlpha2.callTool("delegate", args);
      assert.equal(replay.jobId, created.jobId);
      assert.equal(replay.deduplicated, true);
      assert.equal(posts, 1);

      // Bot Beta with a different ownerId (or no ownerId) on the exact same URL/key/stateDir stays isolated.
      for (const extraEnv of [{ GROKBOT_BRIDGE_OWNER_ID: "bot-beta" }, {}]) {
        const cfgOther = loadConfig({
          DSH_SECRET_GROKBOT_WEBHOOK_URL: "https://hooks.example.com/shared-gateway/v2",
          DSH_SECRET_GROKBOT_WEBHOOK_KEY: "prod-key-alpha-v2-999",
          GROKBOT_BRIDGE_STATE_DIR: stateDir,
          ...extraEnv,
        });
        const bridgeOther = createBridge({ config: cfgOther, ledger, fetchImpl });
        await assert.rejects(bridgeOther.callTool("delegate", args), { code: "conflict" });
        for (const tool of ["status", "wait", "result"]) {
          await assert.rejects(bridgeOther.callTool(tool, { jobId: created.jobId }), { code: "not_found" });
        }
      }

      // Invalid GROKBOT_BRIDGE_OWNER_ID fails closed on all tools.
      const cfgBadOwner = loadConfig({
        DSH_SECRET_GROKBOT_WEBHOOK_URL: "https://hooks.example.com/shared-gateway/v2",
        DSH_SECRET_GROKBOT_WEBHOOK_KEY: "prod-key-alpha-v2-999",
        GROKBOT_BRIDGE_OWNER_ID: "bad\nowner",
        GROKBOT_BRIDGE_STATE_DIR: stateDir,
      });
      const bridgeBadOwner = createBridge({ config: cfgBadOwner, ledger, fetchImpl });
      await assert.rejects(bridgeBadOwner.callTool("status", { jobId: created.jobId }), { code: "config_invalid" });
      await assert.rejects(bridgeBadOwner.callTool("delegate", args), { code: "config_invalid" });
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
});

test("explicit ownerScope migration adopts URL-scoped jobs/requests before URL rotation without exposing other Bots", async () => {
  // 1. CLI migration (`cli/migrate-owner.js`) migrates only records matching the
  // verified source URL scope, survives subsequent URL + key rotation, and leaves
  // another Bot's records untouched and isolated.
  {
    const stateDir = mkStateDir();
    const ledger = createLedger({ stateDir });
    await ledger.ensureDirs();
    try {
      let posts = 0;
      const tokens = new Map();
      const fetchImpl = async (_url, init) => {
        posts += 1;
        const parsed = await new Response(init.body).json();
        tokens.set(parsed.jobId, parsed.replyToken);
        return new Response('{"success":true}', { status: 200 });
      };
      const urlA1 = "https://hooks.example.com/bot-a/v1";
      const urlA2 = "https://hooks.example.com/bot-a/v2";
      const urlB = "https://hooks.example.com/bot-b/v1";
      const keyA1 = "prod-key-a-v1-initial-01";
      const keyA2 = "prod-key-a-v2-rotated-02";
      const keyB = "prod-key-b-v1-other-0001";

      const bridgeA1 = createBridge({
        config: loadConfig({
          DSH_SECRET_GROKBOT_WEBHOOK_URL: urlA1,
          DSH_SECRET_GROKBOT_WEBHOOK_KEY: keyA1,
          GROKBOT_BRIDGE_STATE_DIR: stateDir,
        }),
        ledger,
        fetchImpl,
      });
      const bridgeB = createBridge({
        config: loadConfig({
          DSH_SECRET_GROKBOT_WEBHOOK_URL: urlB,
          DSH_SECRET_GROKBOT_WEBHOOK_KEY: keyB,
          GROKBOT_BRIDGE_STATE_DIR: stateDir,
        }),
        ledger,
        fetchImpl,
      });

      const argsA = { requestId: "req-adopt-cli-a-01", target: "research", prompt: "bot a before adoption" };
      const argsB = { requestId: "req-adopt-cli-b-01", target: "research", prompt: "bot b stays isolated" };
      const jobA = await bridgeA1.callTool("delegate", argsA);
      const jobB = await bridgeB.callTool("delegate", argsB);
      assert.equal(posts, 2);

      const ansA = await runAnswerCli({ jobId: jobA.jobId, token: tokens.get(jobA.jobId), body: "answer A persisted", stateDir });
      assert.equal(ansA.code, 0, ansA.stderr);
      const ansB = await runAnswerCli({ jobId: jobB.jobId, token: tokens.get(jobB.jobId), body: "answer B private", stateDir });
      assert.equal(ansB.code, 0, ansB.stderr);

      // Run explicit migration CLI verifying urlA1 -> bot-alpha.
      const migEnv = buildServerEnv({
        stateDir,
        extra: { DSH_SECRET_GROKBOT_WEBHOOK_URL: urlA1 },
      });
      const mig = await runCli(process.execPath, [MIGRATE_OWNER_CLI, "--state-dir", stateDir, "--owner-id", "bot-alpha"], { env: migEnv });
      assert.equal(mig.code, 0, mig.stderr);
      assert.deepEqual(JSON.parse(mig.stdout.trim()), {
        ok: true,
        jobsMigrated: 1,
        jobsSkipped: 1,
        requestsMigrated: 1,
        requestsSkipped: 1,
      });

      // Re-running migration is idempotent (0 further changes).
      const mig2 = await runCli(process.execPath, [MIGRATE_OWNER_CLI, "--state-dir", stateDir, "--owner-id", "bot-alpha"], { env: migEnv });
      assert.equal(mig2.code, 0, mig2.stderr);
      assert.deepEqual(JSON.parse(mig2.stdout.trim()), {
        ok: true,
        jobsMigrated: 0,
        jobsSkipped: 2,
        requestsMigrated: 0,
        requestsSkipped: 2,
      });

      // Bot A rotates BOTH webhook URL and bearer key under GROKBOT_BRIDGE_OWNER_ID=bot-alpha.
      const bridgeA2 = createBridge({
        config: loadConfig({
          DSH_SECRET_GROKBOT_WEBHOOK_URL: urlA2,
          DSH_SECRET_GROKBOT_WEBHOOK_KEY: keyA2,
          GROKBOT_BRIDGE_OWNER_ID: "bot-alpha",
          GROKBOT_BRIDGE_STATE_DIR: stateDir,
        }),
        ledger,
        fetchImpl,
      });
      const resA = await bridgeA2.callTool("result", { jobId: jobA.jobId });
      assert.equal(resA.status, "completed");
      assert.equal(resA.content, "answer A persisted");
      const replayA = await bridgeA2.callTool("delegate", argsA);
      assert.equal(replayA.jobId, jobA.jobId);
      assert.equal(replayA.deduplicated, true);
      assert.equal(posts, 2, "identical replay after adoption and URL rotation must not re-POST");

      // Cross-Bot isolation still holds in both directions.
      await assert.rejects(bridgeA2.callTool("result", { jobId: jobB.jobId }), { code: "not_found" });
      await assert.rejects(bridgeA2.callTool("delegate", argsB), { code: "conflict" });
      assert.equal((await bridgeB.callTool("result", { jobId: jobB.jobId })).content, "answer B private");
      await assert.rejects(bridgeB.callTool("result", { jobId: jobA.jobId }), { code: "not_found" });
      await assert.rejects(bridgeB.callTool("delegate", argsA), { code: "conflict" });
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }

  // 2. Startup opt-in (`GROKBOT_BRIDGE_ADOPT_URL_SCOPE=1`) migrates on first run
  // while still pointing at the old URL, then survives subsequent URL rotation with
  // the flag removed; misconfigured adoption without OWNER_ID fails closed.
  {
    const stateDir = mkStateDir();
    const ledger = createLedger({ stateDir });
    await ledger.ensureDirs();
    try {
      let posts = 0;
      let capturedToken = null;
      const fetchImpl = async (_url, init) => {
        posts += 1;
        capturedToken = (await new Response(init.body).json()).replyToken;
        return new Response('{"success":true}', { status: 200 });
      };
      const url1 = "https://hooks.example.com/bot-optin/v1";
      const url2 = "https://hooks.example.com/bot-optin/v2";
      const key1 = "prod-key-optin-v1-0001";
      const key2 = "prod-key-optin-v2-0002";

      const bridgeBefore = createBridge({
        config: loadConfig({
          DSH_SECRET_GROKBOT_WEBHOOK_URL: url1,
          DSH_SECRET_GROKBOT_WEBHOOK_KEY: key1,
          GROKBOT_BRIDGE_STATE_DIR: stateDir,
        }),
        ledger,
        fetchImpl,
      });
      const args = { requestId: "req-adopt-env-01", target: "research", prompt: "adopt via env" };
      const created = await bridgeBefore.callTool("delegate", args);
      const ans = await runAnswerCli({ jobId: created.jobId, token: capturedToken, body: "adopted env answer", stateDir });
      assert.equal(ans.code, 0, ans.stderr);

      // Step 1: adopt GROKBOT_BRIDGE_OWNER_ID on the current URL with GROKBOT_BRIDGE_ADOPT_URL_SCOPE=1.
      const bridgeAdopt = createBridge({
        config: loadConfig({
          DSH_SECRET_GROKBOT_WEBHOOK_URL: url1,
          DSH_SECRET_GROKBOT_WEBHOOK_KEY: key1,
          GROKBOT_BRIDGE_OWNER_ID: "bot-optin",
          GROKBOT_BRIDGE_ADOPT_URL_SCOPE: "1",
          GROKBOT_BRIDGE_STATE_DIR: stateDir,
        }),
        ledger,
        fetchImpl,
      });
      assert.equal((await bridgeAdopt.callTool("result", { jobId: created.jobId })).content, "adopted env answer");
      assert.equal((await bridgeAdopt.callTool("delegate", args)).deduplicated, true);
      assert.equal(posts, 1);

      // Step 2: rotate URL and key without the adoption flag — migrated records remain owned by bot-optin.
      const bridgeRotated = createBridge({
        config: loadConfig({
          DSH_SECRET_GROKBOT_WEBHOOK_URL: url2,
          DSH_SECRET_GROKBOT_WEBHOOK_KEY: key2,
          GROKBOT_BRIDGE_OWNER_ID: "bot-optin",
          GROKBOT_BRIDGE_STATE_DIR: stateDir,
        }),
        ledger,
        fetchImpl,
      });
      assert.equal((await bridgeRotated.callTool("result", { jobId: created.jobId })).content, "adopted env answer");
      assert.equal((await bridgeRotated.callTool("delegate", args)).deduplicated, true);
      assert.equal(posts, 1);

      // Another Bot attempting GROKBOT_BRIDGE_ADOPT_URL_SCOPE=1 against the already-migrated records stays isolated.
      const bridgeIntruder = createBridge({
        config: loadConfig({
          DSH_SECRET_GROKBOT_WEBHOOK_URL: url1,
          DSH_SECRET_GROKBOT_WEBHOOK_KEY: key1,
          GROKBOT_BRIDGE_OWNER_ID: "bot-intruder",
          GROKBOT_BRIDGE_ADOPT_URL_SCOPE: "1",
          GROKBOT_BRIDGE_STATE_DIR: stateDir,
        }),
        ledger,
        fetchImpl,
      });
      await assert.rejects(bridgeIntruder.callTool("result", { jobId: created.jobId }), { code: "not_found" });
      await assert.rejects(bridgeIntruder.callTool("delegate", args), { code: "conflict" });

      // GROKBOT_BRIDGE_ADOPT_URL_SCOPE=1 without GROKBOT_BRIDGE_OWNER_ID fails closed.
      const bridgeMisconfigured = createBridge({
        config: loadConfig({
          DSH_SECRET_GROKBOT_WEBHOOK_URL: url1,
          DSH_SECRET_GROKBOT_WEBHOOK_KEY: key1,
          GROKBOT_BRIDGE_ADOPT_URL_SCOPE: "1",
          GROKBOT_BRIDGE_STATE_DIR: stateDir,
        }),
        ledger,
        fetchImpl,
      });
      await assert.rejects(bridgeMisconfigured.callTool("status", { jobId: created.jobId }), { code: "config_invalid" });
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
});

test("migrate-owner CLI fails closed on nonexistent or uninitialized state-dir without creating directories", async () => {
  const scratch = mkStateDir();
  try {
    const url = "https://hooks.example.com/bot-missing/v1";
    const env = buildServerEnv({ stateDir: scratch, extra: { DSH_SECRET_GROKBOT_WEBHOOK_URL: url } });

    // 1. Relative path resolving to a nonexistent directory must fail, print resolved path, and create nothing.
    const relMissing = "does-not-exist-ledger";
    const resolvedMissing = path.resolve(scratch, relMissing);
    const res1 = await runCli(
      process.execPath,
      [MIGRATE_OWNER_CLI, "--state-dir", relMissing, "--owner-id", "bot-rel"],
      { env, cwd: scratch },
    );
    assert.equal(res1.code, 1, `expected failure for missing state-dir, got stdout=${res1.stdout}`);
    assert.ok(res1.stderr.includes(resolvedMissing), `stderr must include resolved path ${resolvedMissing}; got: ${res1.stderr}`);
    assert.equal(fs.existsSync(resolvedMissing), false, "CLI must not create a missing state directory");

    // 2. Existing empty directory (no jobs/ or requests/) must fail without creating subdirectories.
    const emptyDir = path.join(scratch, "empty-dir");
    fs.mkdirSync(emptyDir);
    const res2 = await runCli(
      process.execPath,
      [MIGRATE_OWNER_CLI, "--state-dir", emptyDir, "--owner-id", "bot-empty"],
      { env },
    );
    assert.equal(res2.code, 1);
    assert.ok(res2.stderr.includes(emptyDir), `stderr must include resolved path ${emptyDir}; got: ${res2.stderr}`);
    assert.deepEqual(fs.readdirSync(emptyDir), [], "CLI must not initialize subdirectories in an uninitialized directory");
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("ownerScope migration blocks active old-scope server, in-flight delegations, and concurrent writers", async () => {
  // 1. Running old-scope MCP server process blocks cli/migrate-owner.js; stopping it allows migration to succeed.
  {
    const fake = await startFakeWebhook();
    const stateDir = mkStateDir();
    const env = buildServerEnv({ harnessUrl: fake.url, stateDir });
    const child = spawn(process.execPath, [SERVER_ENTRY], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    const waitForReady = () => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`server not ready; stderr=${stderr}`)), 5000);
      const check = () => {
        if (stderr.includes("server ready")) {
          clearTimeout(timer);
          child.stderr.off("data", check);
          resolve();
        }
      };
      child.stderr.on("data", check);
      check();
    });
    const waitForId = (id) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`missing reply ${id}; stdout=${stdout}`)), 5000);
      const check = () => {
        for (const line of stdout.split("\n")) {
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.id === id) {
              clearTimeout(timer);
              child.stdout.off("data", check);
              resolve(msg);
              return;
            }
          } catch { /* partial */ }
        }
      };
      child.stdout.on("data", check);
      check();
    });
    try {
      await waitForReady();
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "mig-test", version: "1" } } })}\n`);
      await waitForId(1);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "delegate", arguments: { requestId: "req-active-srv-01", target: "research", prompt: "before cutover" } } })}\n`);
      await waitForId(2);

      // While old server is still running, CLI must refuse to migrate.
      const blocked = await runCli(
        process.execPath,
        [MIGRATE_OWNER_CLI, "--state-dir", stateDir, "--owner-id", "bot-cutover"],
        { env },
      );
      assert.equal(blocked.code, 1, `migration must fail while old server runs; stdout=${blocked.stdout}`);
      assert.match(blocked.stderr, /still running/i);

      // Stop old server cleanly; migration now succeeds and adopts both job and request.
      child.stdin.end();
      const exitCode = await new Promise((resolve) => child.on("close", resolve));
      assert.equal(exitCode, 0);

      const migrated = await runCli(
        process.execPath,
        [MIGRATE_OWNER_CLI, "--state-dir", stateDir, "--owner-id", "bot-cutover"],
        { env },
      );
      assert.equal(migrated.code, 0, migrated.stderr);
      assert.deepEqual(JSON.parse(migrated.stdout.trim()), {
        ok: true,
        jobsMigrated: 1,
        jobsSkipped: 0,
        requestsMigrated: 1,
        requestsSkipped: 0,
      });
    } finally {
      if (child.exitCode === null) child.kill();
      await fake.close();
      fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }

  // 2. Active request reservation blocks migration; active migration lock blocks new delegate();
  //    concurrent old-scope write detected by post-pass verification fails closed.
  {
    const stateDir = mkStateDir();
    const ledger = createLedger({ stateDir, lockOptions: { retryMs: 15, waitMs: 250 } });
    await ledger.ensureDirs();
    try {
      const fromScope = sha256hex("prod\0url\0https://hooks.example.com/old");
      const toScope = sha256hex("prod\0owner\0bot-new");

      // 2a. Held request lock blocks migrateOwnerScope when drain budget expires.
      let releaseReqLock;
      const reqLockEntered = new Promise((resolve) => {
        void ledger.withRequestLock("req-inflight-drain-1", async () => {
          resolve();
          await new Promise((done) => { releaseReqLock = done; });
        });
      });
      await reqLockEntered;
      await assert.rejects(
        () => ledger.migrateOwnerScope({ fromScope, toScope, drainWaitMs: 80 }),
        { code: "migration_blocked_active_delegation" },
      );
      releaseReqLock();
      await new Promise((r) => setTimeout(r, 40));

      // 2b. While .migration.lock is live, delegate() fails with migration_in_progress and leaves no records.
      const cfg = loadConfig({
        DSH_SECRET_GROKBOT_WEBHOOK_URL: "https://hooks.example.com/old",
        DSH_SECRET_GROKBOT_WEBHOOK_KEY: "prod-key-mig-barrier-01",
        GROKBOT_BRIDGE_STATE_DIR: stateDir,
      });
      const bridge = createBridge({
        config: cfg,
        ledger,
        fetchImpl: async () => new Response('{"success":true}', { status: 200 }),
      });
      await withDirLock(path.join(stateDir, ".migration.lock"), async () => {
        await assert.rejects(
          () => bridge.callTool("delegate", {
            requestId: "req-blocked-by-mig-1",
            target: "research",
            prompt: "must not write during migration",
          }),
          { code: "migration_in_progress" },
        );
      });
      assert.equal(await ledger.readRequestRaw("req-blocked-by-mig-1"), null);
      assert.deepEqual(fs.readdirSync(path.join(stateDir, "jobs")).filter((n) => n.endsWith(".json")), []);

      // 2c. If a concurrent old-scope writer somehow creates a new fromScope job after
      //     jobsDir listing (simulated via a custom job appearing before post-pass), fail closed.
      const existingJobId = "job_aaaa1111bbbb2222cccc3333dddd4444";
      await ledger.createJob({
        jobId: existingJobId,
        target: "research",
        prompt: "first job",
        tokenHash: sha256hex("tok-first"),
        deadlineAt: Date.now() + 60_000,
        requestId: "req-existing-mig-01",
        ownerScope: fromScope,
      });
      const sneakyJobId = "job_eeee5555ffff6666aaaa7777bbbb8888";
      // Trigger directly via a concurrent writer writing a raw fromScope job file while
      // existingJobId is briefly locked by another reader before migrateOwnerScope processes it.
      let releaseHold;
      const held = new Promise((resolve) => {
        void withDirLock(path.join(stateDir, "jobs", `${existingJobId}.lock`), async () => {
          resolve();
          await new Promise((done) => { releaseHold = done; });
        });
      });
      await held;
      const migPromise = ledger.migrateOwnerScope({ fromScope, toScope, drainWaitMs: 50 });
      // Wait for migrateOwnerScope to list jobsDir and block on existingJobId.lock, then drop sneakyJobId.json.
      await new Promise((r) => setTimeout(r, 40));
      fs.writeFileSync(
        path.join(stateDir, "jobs", `${sneakyJobId}.json`),
        `${JSON.stringify({
          jobId: sneakyJobId,
          target: "research",
          promptPreview: "sneaky",
          tokenHash: sha256hex("tok-sneaky"),
          status: "waiting",
          revision: 1,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          deadlineAt: Date.now() + 60_000,
          ownerScope: fromScope,
          lateAnswers: 0,
          invalidAttempts: 0,
          history: [],
        }, null, 2)}\n`,
        "utf8",
      );
      releaseHold();
      await assert.rejects(migPromise, { code: "migration_concurrent_writer" });

      // Re-running migration once the rogue writer is gone adopts the remaining job cleanly.
      const clean = await ledger.migrateOwnerScope({ fromScope, toScope, drainWaitMs: 50 });
      assert.equal(clean.jobsMigrated, 1);
      assert.equal((await ledger.getJob(sneakyJobId)).ownerScope, toScope);

      // 4. server.js fails closed at startup when .migration.lock is active (refuses to serve).
      const lockDir = path.join(stateDir, ".migration.lock");
      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(
        path.join(lockDir, "owner-live0001"),
        `${JSON.stringify({ pid: process.pid, host: os.hostname(), createdAt: Date.now() })}\n`,
        "utf8",
      );
      try {
        const serverPath = fileURLToPath(new URL("../server.js", import.meta.url));
        const res = spawnSync(process.execPath, [serverPath], {
          input: "",
          encoding: "utf8",
          timeout: 10_000,
          env: {
            ...process.env,
            GROKBOT_BRIDGE_TEST_MODE: "1",
            GROKBOT_BRIDGE_TEST_HARNESS_URL: "http://127.0.0.1:18080/hooks/test",
            GROKBOT_BRIDGE_TEST_KEY: "test-key-migstart01",
            GROKBOT_BRIDGE_STATE_DIR: stateDir,
          },
        });
        assert.notEqual(res.status, 0, "server.js must refuse to start while .migration.lock is held");
        assert.match(res.stderr, /refusing to start|migration/i);
        const serversDir = path.join(stateDir, ".servers");
        assert.equal(!fs.existsSync(serversDir) || fs.readdirSync(serversDir).length === 0, true, "server marker must not remain when startup refuses");
      } finally {
        fs.rmSync(lockDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
});

test("mcp-stdio: handles >256 bytes leading whitespace without wedging and caps whitespace preamble at 64 KiB", async () => {
  const runCase = async (chunks) => {
    const input = new PassThrough();
    const output = new PassThrough();
    let outText = "";
    output.on("data", (d) => { outText += d.toString("utf8"); });
    const stdio = serveStdio({
      input,
      output,
      handleRequest: async (msg) => (msg.method === "ping" ? { pong: true } : undefined),
    });
    for (const chunk of chunks) {
      input.write(chunk);
      await new Promise((r) => setTimeout(r, 5));
    }
    input.end();
    await stdio.done;
    return outText;
  };

  const pingBody = JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" });
  const pingLen = Buffer.byteLength(pingBody, "utf8");

  // >256 bytes of leading spaces before Content-Length frame must still detect 'headers' and succeed.
  const outHeaders = await runCase([" ".repeat(400), `Content-Length: ${pingLen}\r\n\r\n${pingBody}`]);
  assert.match(outHeaders, /^Content-Length: \d+\r\n\r\n/);
  assert.ok(outHeaders.includes('"pong":true'));

  // >256 bytes of leading newlines/spaces before JSON line must still detect 'lines' and succeed.
  const outLines = await runCase([" \r\n\t".repeat(150), `${pingBody}\n`]);
  assert.ok(outLines.includes('"pong":true'));

  // >64 KiB of whitespace without any message must emit -32600 invalid request instead of growing unbounded.
  const outFlood = await runCase([" ".repeat(40 * 1024), " ".repeat(40 * 1024)]);
  assert.ok(outFlood.includes("-32600"), `expected -32600 error on oversized preamble, got: ${outFlood}`);
});

test("postWebhook verifies HTTP 200 JSON {success:true} contract and redacts unexpected 2xx bodies", async () => {
  const { postWebhook } = await import("../lib/http.js");
  const secretKey = "prod-key-2xx-contract-01";
  const url = "https://hooks.example.com/automations/webhook/test";

  const ok = await postWebhook({
    url,
    key: secretKey,
    payload: { ping: 1 },
    fetchImpl: async () => new Response('{"success":true}', { status: 200 }),
  });
  assert.equal(ok.outcome, "accepted");

  const rejected = await postWebhook({
    url,
    key: secretKey,
    payload: { ping: 1 },
    fetchImpl: async () => new Response(`{"success":false,"detail":"echo ${secretKey}"}`, { status: 200 }),
  });
  assert.equal(rejected.outcome, "rejected");
  assert.ok(!rejected.preview.includes(secretKey), "rejected 200 preview must be redacted");

  for (const [status, body] of [
    [200, "<html>login page</html>"],
    [200, '{"ok":true}'],
    [202, "accepted without body"],
    [204, null],
  ]) {
    const res = await postWebhook({
      url,
      key: secretKey,
      payload: { ping: 1 },
      fetchImpl: async () => new Response(body, { status }),
    });
    assert.equal(res.outcome, "uncertain", `HTTP ${status} (${body}) must resolve to uncertain, not accepted`);
  }
});
