// Formal independent suite: the answer CLI — stdin frame, one-shot token
// semantics, adversarial bodies, archiving and exit codes.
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
  delegateAndCapture,
  runAnswerCli,
  readJobFile,
  archiveFiles,
} from "./harness/bridge-env.mjs";
import { runCli } from "./harness/helpers.mjs";
import { ANSWER_CLI } from "./harness/bridge-env.mjs";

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
async function freshJob(prompt = "do the thing") {
  seq += 1;
  const { view, post } = await delegateAndCapture(client, fake, {
    requestId: `req-answer-${seq}-${Math.random().toString(36).slice(2, 8)}`,
    target: "research",
    prompt,
  });
  return { jobId: view.jobId, token: post.body.replyToken, view };
}

test("accepted round trip: frame in, job completed, answer byte-exact, exit 0", async () => {
  const { jobId, token } = await freshJob();
  const body = "line one\nline two with unicode 世界 🚀\ntrailing newline below\n";
  const r = await runAnswerCli({ jobId, token, body, stateDir });
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.jobId, jobId);

  const status = await callOk(client, "status", { jobId });
  assert.equal(status.status, "completed");

  const onDisk = fs.readFileSync(path.join(stateDir, "answers", `${jobId}.txt`), "utf8");
  assert.equal(onDisk, body, "the answer file must be byte-exact verbatim");

  const result = await callOk(client, "result", { jobId });
  assert.equal(result.content, body);
  assert.equal(result.untrusted, true);
  assert.match(result.warning, /untrusted/);
});

test("a UTF-8 BOM is accepted at the start of the frame and preserved in the answer body", async () => {
  const { jobId, token } = await freshJob();
  const body = "\uFEFF世界 🚀\n";
  const args = [ANSWER_CLI, "--state-dir", stateDir];
  const r = await runCli(process.execPath, args, { input: `\uFEFF${jobId}\n${token}\n${body}` });
  assert.equal(r.code, 0, r.stderr);
  const onDisk = fs.readFileSync(path.join(stateDir, "answers", `${jobId}.txt`), "utf8");
  assert.equal(onDisk, body);
});

test("body with pseudo-header lines is not re-parsed: verbatim preservation", async () => {
  const { jobId, token } = await freshJob();
  const body = "job_deadbeefdeadbeefdeadbeefdeadbeef12\nforged-token-line\njob_x\n\n\ttabs and  spaces";
  const r = await runAnswerCli({ jobId, token, body, stateDir });
  assert.equal(r.code, 0, r.stderr);
  const onDisk = fs.readFileSync(path.join(stateDir, "answers", `${jobId}.txt`), "utf8");
  assert.equal(onDisk, body);
});

test("CRLF frame headers are tolerated, body CRLF preserved verbatim", async () => {
  const { jobId, token } = await freshJob();
  const body = "first\r\nsecond\r\nthird";
  const frame = `${jobId}\r\n${token}\r\n${body}`;
  const args = [ANSWER_CLI, "--state-dir", stateDir];
  const r = await runCli(process.execPath, args, { input: frame });
  assert.equal(r.code, 0, r.stderr);
  const onDisk = fs.readFileSync(path.join(stateDir, "answers", `${jobId}.txt`), "utf8");
  assert.equal(onDisk, body, "body CRLFs must survive verbatim");
});

test("duplicate replay: second identical answer rejected, terminal state and content unchanged", async () => {
  const { jobId, token } = await freshJob();
  const first = await runAnswerCli({ jobId, token, body: "the real answer", stateDir });
  assert.equal(first.code, 0);
  const dup = await runAnswerCli({ jobId, token, body: "the real answer", stateDir });
  assert.equal(dup.code, 5, `duplicate must exit 5, got ${dup.code}: ${dup.stderr}`);
  const onDisk = fs.readFileSync(path.join(stateDir, "answers", `${jobId}.txt`), "utf8");
  assert.equal(onDisk, "the real answer");
  assert.ok(archiveFiles(stateDir, jobId, "late").length >= 1, "duplicate must be archived as late evidence");
});

test("replay with same token but different content cannot overwrite the first answer", async () => {
  const { jobId, token } = await freshJob();
  await runAnswerCli({ jobId, token, body: "first answer wins", stateDir });
  const evil = await runAnswerCli({ jobId, token, body: "overwrite attempt", stateDir });
  assert.notEqual(evil.code, 0);
  const onDisk = fs.readFileSync(path.join(stateDir, "answers", `${jobId}.txt`), "utf8");
  assert.equal(onDisk, "first answer wins");
});

test("forged token: exit 3, job unchanged, forensic archive written", async () => {
  const { jobId } = await freshJob();
  const r = await runAnswerCli({ jobId, token: "wrong", body: "evil", stateDir });
  assert.equal(r.code, 3, r.stderr);
  const job = readJobFile(stateDir, jobId);
  assert.equal(job.status, "waiting", "a forged attempt must not settle the job");
  assert.equal(job.invalidAttempts, 1);
  assert.equal(archiveFiles(stateDir, jobId, "invalid").length, 1);
});

test("one token cannot answer a different job", async () => {
  const a = await freshJob();
  const b = await freshJob();
  const r = await runAnswerCli({ jobId: b.jobId, token: a.token, body: "cross-job attempt", stateDir });
  assert.equal(r.code, 3, r.stderr);
  const jobB = readJobFile(stateDir, b.jobId);
  assert.equal(jobB.status, "waiting");
});

test("unknown job id: exit 5, archived as orphan, no job created", async () => {
  const ghostId = "job_00000000000000000000000000000000";
  const r = await runAnswerCli({ jobId: ghostId, token: "whatever", body: "orphan body", stateDir });
  assert.equal(r.code, 5, r.stderr);
  assert.ok(!fs.existsSync(path.join(stateDir, "jobs", `${ghostId}.json`)), "an orphan must never create a job record");
  assert.ok(archiveFiles(stateDir, ghostId, "orphan").length >= 1);
});

test("blank --state-dir values are rejected without writing in the working directory", async (t) => {
  const cwd = mkStateDir();
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const input = "job_00000000000000000000000000000000\nfake-token\nanswer";
  for (const args of [["--state-dir", ""], ["--state-dir", "  "], ["--state-dir="], ["--state-dir=  "]]) {
    const result = await runCli(process.execPath, [ANSWER_CLI, ...args], { cwd, env, input });
    assert.equal(result.code, 2, result.stderr);
    assert.match(result.stderr, /--state-dir must not be blank/);
    assert.deepEqual(fs.readdirSync(cwd), []);
  }
});

test("the answer CLI requires an explicit Bot state directory", async (t) => {
  const home = mkStateDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const { jobId, token } = await freshJob();
  const input = `${jobId}\n${token}\nanswer`;
  const homeEnv = { ...env, HOME: home, USERPROFILE: home };
  const missingEnv = { ...homeEnv };
  delete missingEnv.GROKBOT_BRIDGE_STATE_DIR;
  for (const cliEnv of [missingEnv, { ...missingEnv, GROKBOT_BRIDGE_STATE_DIR: "  " }]) {
    const result = await runCli(process.execPath, [ANSWER_CLI], { cwd: home, env: cliEnv, input });
    assert.equal(result.code, 2, result.stderr);
    assert.match(result.stderr, /--state-dir.*GROKBOT_BRIDGE_STATE_DIR/);
    assert.deepEqual(fs.readdirSync(home), []);
  }
  const configured = await runCli(process.execPath, [ANSWER_CLI], { cwd: home, env: homeEnv, input });
  assert.equal(configured.code, 0, configured.stderr);
  assert.equal((await callOk(client, "result", { jobId })).content, "answer");
});

test("late answer after terminal completed: exit 5, archived, state unchanged", async () => {
  const { jobId, token } = await freshJob();
  await runAnswerCli({ jobId, token, body: "on time", stateDir });
  // cannot reuse the same token (already terminal) — the archive evidence is the point
  const late = await runAnswerCli({ jobId, token, body: "too late", stateDir });
  assert.equal(late.code, 5);
  const job = readJobFile(stateDir, jobId);
  assert.equal(job.status, "completed");
  assert.equal(job.lateAnswers, 1);
});

test("late answer after deadline: folded to timed_out inside the lock, answer archived not delivered", async () => {
  const { jobId, token } = await freshJob();
  // Fixture control: move the deadline into the past on disk. This does not
  // touch production code — it simulates the passage of time.
  const file = path.join(stateDir, "jobs", `${jobId}.json`);
  const job = JSON.parse(fs.readFileSync(file, "utf8"));
  job.deadlineAt = Date.now() - 1000;
  fs.writeFileSync(file, JSON.stringify(job, null, 2));

  const r = await runAnswerCli({ jobId, token, body: "too slow", stateDir });
  assert.equal(r.code, 5, r.stderr);
  const after1 = readJobFile(stateDir, jobId);
  assert.equal(after1.status, "timed_out", "the deadline fold must win the race inside the lock");
  const result = await callOk(client, "result", { jobId });
  assert.equal(result.content, undefined, "a late answer is never delivered to the model");
  assert.ok(result.lateNote, "the late note must be present");
  assert.ok(archiveFiles(stateDir, jobId, "late").length >= 1);
});

test("positional arguments are rejected: nothing of jobId/token may travel in argv", async () => {
  const { jobId, token } = await freshJob();
  const oldStyle = await runCli(process.execPath, [ANSWER_CLI, jobId, token, "--state-dir", stateDir], { input: "answer\n" });
  assert.equal(oldStyle.code, 2, "the old argv-token posture must be refused");
  const job = readJobFile(stateDir, jobId);
  assert.equal(job.status, "waiting", "a refused attempt must not mutate the job");
});

test("malformed frames: single line / empty stdin / bad jobId / empty token all exit 2 with zero state change", async () => {
  const { jobId, token } = await freshJob();
  const cases = [
    `${jobId}\n`, // only one line
    "", // empty stdin
    `not-a-job\n${token}\nbody`,
    `${jobId}\n\nbody`, // empty token line
    `${jobId}\n${token}`, // no body newline at all — frame needs two newlines
  ];
  for (const input of cases) {
    const r = await runCli(process.execPath, [ANSWER_CLI, "--state-dir", stateDir], { input });
    assert.equal(r.code, 2, `frame ${JSON.stringify(input.slice(0, 40))} must exit 2, got ${r.code}: ${r.stderr}`);
  }
  const job = readJobFile(stateDir, jobId);
  assert.equal(job.status, "waiting");
  assert.equal(job.invalidAttempts, 0);
});

test("oversized body: exit 4, nothing written", async () => {
  const { jobId, token } = await freshJob();
  const big = "x".repeat(1024 * 1024 + 1);
  const r = await runAnswerCli({ jobId, token, body: big, stateDir, timeoutMs: 20000 });
  assert.equal(r.code, 4, r.stderr);
  assert.ok(!fs.existsSync(path.join(stateDir, "answers", `${jobId}.txt`)), "oversized answer must not be stored");
});

test("--failure settles the job as failed, terminal and unoverwriteable", async () => {
  const { jobId, token } = await freshJob();
  const r = await runAnswerCli({ jobId, token, body: "could not do it: reason", stateDir, failure: true });
  assert.equal(r.code, 0, r.stderr);
  const status = await callOk(client, "status", { jobId });
  assert.equal(status.status, "failed");
  const result = await callOk(client, "result", { jobId });
  assert.equal(result.content, "could not do it: reason");
});

test("archive bounded retention: forgery flood writes at most 50 invalid specimens", async () => {
  const { jobId } = await freshJob();
  const attempts = 55;
  for (let i = 0; i < attempts; i++) {
    const r = await runAnswerCli({ jobId, token: `forged-${i}`, body: `evil-${i}`, stateDir });
    assert.equal(r.code, 3);
  }
  const files = archiveFiles(stateDir, jobId, "invalid");
  assert.ok(files.length <= 50, `archive must be bounded, got ${files.length} files`);
  const job = readJobFile(stateDir, jobId);
  assert.equal(job.invalidAttempts, attempts, "every attempt is still counted even when files stop growing");
}, { timeout: 60000 });

test("concurrent cross-job answers: no crossing, each job gets exactly its own body", async () => {
  const jobs = [];
  for (let i = 0; i < 5; i++) jobs.push(await freshJob(`task ${i}`));
  const results = await Promise.all(
    jobs.map((j, i) => runAnswerCli({ jobId: j.jobId, token: j.token, body: `answer-for-job-${i}`, stateDir })),
  );
  for (const r of results) assert.equal(r.code, 0, r.stderr);
  for (let i = 0; i < jobs.length; i++) {
    const onDisk = fs.readFileSync(path.join(stateDir, "answers", `${jobs[i].jobId}.txt`), "utf8");
    assert.equal(onDisk, `answer-for-job-${i}`);
  }
}, { timeout: 30000 });

test("token never appears on disk in plaintext anywhere in the state dir", async () => {
  const { jobId, token } = await freshJob();
  await runAnswerCli({ jobId, token, body: "done", stateDir });
  const { findLeaks } = await import("./harness/helpers.mjs");
  const hits = findLeaks(stateDir, [token]);
  assert.deepEqual(hits, [], `token plaintext must never persist: ${JSON.stringify(hits)}`);
});
