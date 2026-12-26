// Regression suite for setup template formatting and orphan archive bounds:
//   1. Setup template submits UTF-8 answer frames without shell interpolation.
//   2. Orphan archiving must be globally bounded: many distinct random job ids
//      must not grow the archive without limit.
import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { startFakeWebhook } from "./harness/fake-webhook.mjs";
import {
  buildServerEnv,
  mkStateDir,
  startServer,
  delegateAndCapture,
  runAnswerCli,
  ANSWER_CLI,
} from "./harness/bridge-env.mjs";
import { renderSetupTemplate } from "../lib/template.js";
import { ORPHAN_MAX_FILES } from "../lib/ledger.js";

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

// ---------- 1. Setup template delivery ----------

function extractPowerShellBlock(template) {
  const lines = template.split("\n");
  const start = lines.findIndex((l) => /PowerShell \(this machine\)/.test(l));
  const end = lines.findIndex((l, i) => i > start && /POSIX \(bash\) equivalent/.test(l));
  assert.ok(start >= 0 && end > start, "template must contain a PowerShell example before the POSIX one");
  return lines.slice(start + 1, end);
}

test("setup template: PowerShell reads a UTF-8 frame from a file", () => {
  const tpl = renderSetupTemplate({ answerCliPath: ANSWER_CLI });
  const block = extractPowerShellBlock(tpl);

  assert.ok(block.includes("$OutputEncoding = [System.Text.UTF8Encoding]::new($false)"));
  assert.ok(block.some((line) => line.startsWith("Get-Content -Raw -Encoding UTF8 -LiteralPath '<PATH-TO-PRIVATE-FRAME>' | node ")));
});

test("setup template: the answer frame is never substituted into shell source", () => {
  const tpl = renderSetupTemplate({ answerCliPath: ANSWER_CLI });
  assert.match(tpl, /Do not put any part of the frame\s+in a script or command/);
  assert.doesNotMatch(tpl, /<jobId>|<replyToken>|<your answer text>/);
});

test("setup template: POSIX redirects stdin from the frame file", () => {
  const tpl = renderSetupTemplate({ answerCliPath: ANSWER_CLI });
  const lines = tpl.split("\n");
  const start = lines.findIndex((l) => /POSIX \(bash\) equivalent/.test(l));
  assert.ok(start >= 0);
  const block = lines.slice(start + 1);
  assert.ok(block.some((line) => line.startsWith("node ") && line.endsWith(" < '<PATH-TO-PRIVATE-FRAME>'")));
});

test("setup template: generated commands preserve UTF-8 answers end-to-end", async () => {
  const windows = process.platform === "win32";
  const template = renderSetupTemplate({ answerCliPath: ANSWER_CLI, stateDir });
  const lines = windows
    ? extractPowerShellBlock(template).filter((line) => /^\$OutputEncoding|^Get-Content/.test(line))
    : template.split("\n").filter((line) => line.startsWith("node "));
  const { execFileSync } = await import("node:child_process");
  for (const shell of windows ? ["powershell.exe", "pwsh"] : ["bash"]) {
    const { view, post } = await delegateAndCapture(client, fake, {
      requestId: `req-r7-tpl-${shell.replace(".", "-")}`,
      target: "research",
      prompt: "template exec",
    });
    const answer = "世界 🌍\nPlain text with quotes: ' and \"";
    const framePath = path.join(stateDir, "r7-private-frame's.txt");
    const scriptPath = path.join(stateDir, windows ? "r7-template.ps1" : "r7-template.sh");
    const frameLiteral = framePath.replace(/'/g, windows ? "''" : "'\\''");
    fs.writeFileSync(framePath, `${view.jobId}\n${post.body.replyToken}\n${answer}`, { encoding: "utf8", mode: 0o600 });
    const script = lines.join("\n").replace("<PATH-TO-PRIVATE-FRAME>", () => frameLiteral);
    fs.writeFileSync(scriptPath, script + "\n", "utf8");
    const args = windows ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath] : [scriptPath];
    try {
      assert.match(execFileSync(shell, args, { encoding: "utf8" }), /"ok":true/);
    } finally {
      fs.rmSync(framePath, { force: true });
    }
    const status = await client.callTool("status", { jobId: view.jobId });
    assert.equal(JSON.parse(status.content[0].text).status, "completed");
    const onDisk = fs.readFileSync(path.join(stateDir, "answers", `${view.jobId}.txt`), "utf8");
    assert.equal(windows ? onDisk.replace(/\r?\n$/, "") : onDisk, answer);
  }
});

// ---------- 2. Orphan archive global bound ----------

test("orphan archiving is globally bounded across many distinct random job ids", async () => {
  const archiveDir = path.join(stateDir, "archive");
  const countOrphan = () => {
    try {
      return fs.readdirSync(archiveDir).filter((n) => n.includes("-orphan")).length;
    } catch {
      return 0;
    }
  };

  async function blast(n) {
    for (let i = 0; i < n; i++) {
      const ghost = `job_${crypto.randomBytes(16).toString("hex")}`;
      await runAnswerCli({ jobId: ghost, token: "none", body: `orphan body ${i}`, stateDir });
    }
  }

  // Exceed ORPHAN_MAX_FILES, then blast again: the file count must cap at
  // ORPHAN_MAX_FILES and stop growing on subsequent attempts.
  await blast(ORPHAN_MAX_FILES + 20);
  const afterFirst = countOrphan();
  await blast(20);
  const afterSecond = countOrphan();

  assert.equal(afterFirst, ORPHAN_MAX_FILES, `orphan archive must cap at ${ORPHAN_MAX_FILES}, got ${afterFirst}`);
  assert.equal(
    afterSecond,
    afterFirst,
    `orphan archive kept growing (${afterFirst} -> ${afterSecond}); a global cap must stop new files`,
  );
}, { timeout: 120000 });

test("orphan writes never create a job record", async () => {
  const ghost = `job_${crypto.randomBytes(16).toString("hex")}`;
  await runAnswerCli({ jobId: ghost, token: "t", body: "x", stateDir });
  assert.ok(!fs.existsSync(path.join(stateDir, "jobs", `${ghost}.json`)));
});
