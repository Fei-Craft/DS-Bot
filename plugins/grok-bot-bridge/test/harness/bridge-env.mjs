// Shared environment plumbing for the formal bridge test suites.
// Builds the env trio for explicit test mode, starts/stops server processes
// and drives the answer CLI. Zero dependencies beyond the harness modules.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioMcpClient } from "./mcp-stdio-client.mjs";
import { runCli } from "./helpers.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(here, "..", "..");
export const SERVER_ENTRY = path.join(PLUGIN_ROOT, "server.js");
export const ANSWER_CLI = path.join(PLUGIN_ROOT, "cli", "answer.js");
export const MIGRATE_OWNER_CLI = path.join(PLUGIN_ROOT, "cli", "migrate-owner.js");

export const TEST_KEY = "test-key-bridgeformal01"; // explicitly fake, >= 12 chars, test- prefix

/** An env for the server with every relevant variable scrubbed first. */
export function buildServerEnv({ harnessUrl, stateDir, extra = {} }) {
  const env = { ...process.env };
  for (const name of [
    "DSH_SECRET_GROKBOT_WEBHOOK_URL",
    "DSH_SECRET_GROKBOT_WEBHOOK_KEY",
    "GROKBOT_BRIDGE_TEST_MODE",
    "GROKBOT_BRIDGE_TEST_HARNESS_URL",
    "GROKBOT_BRIDGE_TEST_KEY",
    "GROKBOT_BRIDGE_STATE_DIR",
    "GROKBOT_BRIDGE_OWNER_ID",
    "GROKBOT_BRIDGE_ADOPT_URL_SCOPE",
    "GROKBOT_REPLY_TOKEN",
  ]) {
    delete env[name];
  }
  if (harnessUrl !== undefined) {
    env.GROKBOT_BRIDGE_TEST_MODE = "1";
    env.GROKBOT_BRIDGE_TEST_HARNESS_URL = harnessUrl;
    env.GROKBOT_BRIDGE_TEST_KEY = TEST_KEY;
  }
  if (stateDir !== undefined) env.GROKBOT_BRIDGE_STATE_DIR = stateDir;
  return { ...env, ...extra };
}

export function mkStateDir(prefix = "gbb-formal-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Start the MCP server as a child process and run the handshake. */
export async function startServer(env) {
  const client = new StdioMcpClient(process.execPath, [SERVER_ENTRY], { env });
  await client.initialize();
  return client;
}

/** Extract the parsed JSON payload of a successful tool call. */
export function toolJson(client, toolResult) {
  const text = StdioMcpClient.textOf(toolResult);
  return JSON.parse(text);
}

/** Call a tool and assert it did not return isError; returns parsed payload. */
export async function callOk(client, name, args, opts) {
  const res = await client.callTool(name, args, opts);
  const parsed = toolJson(client, res);
  if (res.isError) {
    throw new Error(`tool ${name} returned isError: ${JSON.stringify(parsed)}`);
  }
  return parsed;
}

/** Call a tool expecting a tool-level failure; returns { error, code }. */
export async function callErr(client, name, args, opts) {
  const res = await client.callTool(name, args, opts);
  const parsed = toolJson(client, res);
  if (!res.isError) {
    throw new Error(`tool ${name} unexpectedly succeeded: ${JSON.stringify(parsed)}`);
  }
  return parsed;
}

/**
 * Drive the answer CLI with a stdin frame. `body` is the verbatim answer body.
 * Returns { code, stdout, stderr }.
 */
export function runAnswerCli({ jobId, token, body, stateDir, failure = false, timeoutMs = 15000 }) {
  const args = [ANSWER_CLI];
  if (failure) args.push("--failure");
  if (stateDir) args.push("--state-dir", stateDir);
  const frame = `${jobId}\n${token}\n${body}`;
  // Scrub GROKBOT_REPLY_TOKEN and bridge env leakage from the CLI environment.
  const env = { ...process.env };
  for (const name of [
    "DSH_SECRET_GROKBOT_WEBHOOK_URL",
    "DSH_SECRET_GROKBOT_WEBHOOK_KEY",
    "GROKBOT_BRIDGE_TEST_MODE",
    "GROKBOT_BRIDGE_TEST_HARNESS_URL",
    "GROKBOT_BRIDGE_TEST_KEY",
    "GROKBOT_BRIDGE_OWNER_ID",
    "GROKBOT_BRIDGE_ADOPT_URL_SCOPE",
    "GROKBOT_REPLY_TOKEN",
  ]) {
    delete env[name];
  }
  return runCli(process.execPath, args, { input: frame, env, timeoutMs });
}

/** Read a job record straight from the ledger on disk. */
export function readJobFile(stateDir, jobId) {
  const file = path.join(stateDir, "jobs", `${jobId}.json`);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** List archive files for one job, optionally filtered by kind. */
export function archiveFiles(stateDir, jobId, kind) {
  const dir = path.join(stateDir, "archive");
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((n) => n.startsWith(`${jobId}-${kind ?? ""}`));
}

/** Delegate once and return { view, post } — the tool result and the recorded webhook POST. */
export async function delegateAndCapture(client, fake, args) {
  const before = fake.count();
  const view = await callOk(client, "delegate", args, { timeoutMs: 30000 });
  const post = await fake.waitFor((r) => r.body && r.body.jobId === view.jobId, 10000);
  if (fake.count() - before !== 1) {
    throw new Error(`expected exactly 1 new POST, got ${fake.count() - before}`);
  }
  return { view, post };
}
