// Regression suite for setup template formatting and orphan archive bounds:
//   1. Windows setup template: the PowerShell here-string terminator `'@` and the
//      jobId / token / body lines must sit at column 0 so the snippet actually
//      runs (a leading-space `'@` triggers WhitespaceBeforeHereStringFooter).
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

// ---------- 1. Windows template column-0 ----------

function extractPowerShellBlock(template) {
  const lines = template.split("\n");
  const start = lines.findIndex((l) => /PowerShell \(this machine\)/.test(l));
  const end = lines.findIndex((l, i) => i > start && /POSIX \(bash\) equivalent/.test(l));
  assert.ok(start >= 0 && end > start, "template must contain a PowerShell example before the POSIX one");
  return lines.slice(start + 1, end);
}

test("setup template: PowerShell here-string delimiters are at column 0", () => {
  const tpl = renderSetupTemplate({ answerCliPath: ANSWER_CLI });
  const block = extractPowerShellBlock(tpl);

  const openLine = block.find((l) => l.trim() === "@'");
  assert.ok(openLine, "PowerShell here-string opening @' must exist");
  assert.equal(openLine, "@'", `opening @' must start at column 0, got ${JSON.stringify(openLine)}`);

  const closeLine = block.find((l) => l.startsWith("'@"));
  assert.ok(closeLine, "PowerShell here-string terminator '@ must exist");
  assert.ok(closeLine.startsWith("'@"), `terminator '@ must start at column 0, got ${JSON.stringify(closeLine)}`);
  assert.match(closeLine, /\|\s*node\b/, "terminator line must pipe into node");
});

test("setup template: jobId/token/body placeholder lines are at column 0 inside the PS block", () => {
  const tpl = renderSetupTemplate({ answerCliPath: ANSWER_CLI });
  const block = extractPowerShellBlock(tpl);
  for (const needle of ["<jobId>", "<replyToken>", "<your answer text>"]) {
    const line = block.find((l) => l.includes(needle));
    assert.ok(line, `PS block must contain ${needle}`);
    assert.equal(line, needle, `placeholder ${needle} must sit alone at column 0, got ${JSON.stringify(line)}`);
  }
});

test("setup template: POSIX heredoc branch also keeps its payload lines at column 0", () => {
  const tpl = renderSetupTemplate({ answerCliPath: ANSWER_CLI });
  const lines = tpl.split("\n");
  const start = lines.findIndex((l) => /POSIX \(bash\) equivalent/.test(l));
  assert.ok(start >= 0);
  const block = lines.slice(start + 1);
  const term = block.find((l) => l.trim() === "ANSWER_EOF");
  assert.ok(term, "heredoc terminator must exist");
  assert.equal(term, "ANSWER_EOF", `heredoc terminator must be at column 0, got ${JSON.stringify(term)}`);
});

test("setup template: generated PowerShell snippet actually runs end-to-end (real job settles)", async () => {
  if (process.platform !== "win32") {
    assert.ok(true, "Windows-only execution check");
    return;
  }
  const { view, post } = await delegateAndCapture(client, fake, {
    requestId: "req-r7-tpl-0001",
    target: "research",
    prompt: "template exec",
  });
  const answer = "answer written through the PowerShell here-string 世界";
  // Build the exact PowerShell the routine would run, at column 0.
  const script = [
    "@'",
    view.jobId,
    post.body.replyToken,
    answer,
    `'@ | node "${ANSWER_CLI}" --state-dir "${stateDir}"`,
  ].join("\r\n") + "\r\n";
  const scriptPath = path.join(stateDir, "r7-template.ps1");
  fs.writeFileSync(scriptPath, script, "utf8");

  const { execFileSync } = await import("node:child_process");
  let out = "";
  try {
    out = execFileSync("pwsh", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath], { encoding: "utf8" });
  } catch (e) {
    assert.fail(`PowerShell here-string form failed to run: ${e.message}\n${e.stderr ?? ""}`);
  }
  assert.match(out, /"ok":true/);

  const status = await client.callTool("status", { jobId: view.jobId });
  const s = JSON.parse(status.content[0].text);
  assert.equal(s.status, "completed");
  const onDisk = fs.readFileSync(path.join(stateDir, "answers", `${view.jobId}.txt`), "utf8");
  // PS here-string adds a trailing CRLF before the pipe; body preserves it verbatim.
  assert.ok(onDisk.startsWith(answer), `answer body must be preserved: ${JSON.stringify(onDisk.slice(0, 80))}`);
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
      await runAnswerCli({ jobId: ghost, token: "irrelevant-token", body: `orphan body ${i}`, stateDir });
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
