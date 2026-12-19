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
import { spawn } from "node:child_process";
import { startFakeWebhook } from "./harness/fake-webhook.mjs";
import {
  buildServerEnv,
  mkStateDir,
  startServer,
  callOk,
  delegateAndCapture,
  runAnswerCli,
  archiveFiles,
  ANSWER_CLI,
  SERVER_ENTRY,
} from "./harness/bridge-env.mjs";
import { runCli } from "./harness/helpers.mjs";
import { loadConfig, redact, validateProductionWebhookUrl } from "../lib/config.js";
import { renderSetupTemplate } from "../lib/template.js";
import { createLedger } from "../lib/ledger.js";

test("answer.js redacts configured secrets in invalid archive bodyPreview and uses 0700 dirs on POSIX", async () => {
  const fake = await startFakeWebhook();
  const stateDir = mkStateDir();
  const env = buildServerEnv({ harnessUrl: fake.url, stateDir });
  const client = await startServer(env);
  try {
    if (process.platform !== "win32") {
      const mode = fs.statSync(path.join(stateDir, "jobs")).mode & 0o777;
      assert.equal(mode, 0o700, `expected 0700 jobs dir on POSIX, got ${mode.toString(8)}`);
    }
    const { view } = await delegateAndCapture(client, fake, {
      requestId: "req-redact-ans-01",
      target: "research",
      prompt: "check answer redaction",
    });
    const secretVal = "test-key-bridgeformal01";
    const r = await runCli(process.execPath, [ANSWER_CLI, "--state-dir", stateDir], {
      input: `${view.jobId}\nbad\nleaked ${secretVal} and ${fake.url}`,
      env,
    });
    assert.equal(r.code, 3, r.stderr);
    const files = archiveFiles(stateDir, view.jobId, "invalid");
    assert.equal(files.length, 1);
    const raw = fs.readFileSync(path.join(stateDir, "archive", files[0]), "utf8");
    assert.ok(!raw.includes(secretVal), "archive bodyPreview must redact configured key");
    assert.ok(!raw.includes(fake.url), "archive bodyPreview must redact configured URL");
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
  assert.ok(tpl.includes("'@ | node '/tmp/o''neil/$HOME/`id`/answer.js'"), "PowerShell line must double single quotes");
  assert.ok(tpl.includes("node '/tmp/o'\\''neil/$HOME/`id`/answer.js' <<'ANSWER_EOF'"), "POSIX line must escape single quotes");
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
