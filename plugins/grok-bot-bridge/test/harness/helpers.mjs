// Test helpers: secret-leak scanning, process running, polling. Zero dependencies.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Recursively collect regular files under dir. */
export function walkFiles(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) out.push(p);
    }
  }
  return out;
}

/**
 * Scan a directory tree for forbidden strings (e.g. webhook keys, reply tokens).
 * Returns hits: [{ file, needle }].
 */
export function findLeaks(dir, needles, { maxFileBytes = 10 * 1024 * 1024 } = {}) {
  const hits = [];
  const list = Array.isArray(needles) ? needles : [needles];
  for (const file of walkFiles(dir)) {
    let text;
    try {
      const st = fs.statSync(file);
      if (st.size > maxFileBytes) continue;
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const needle of list) {
      if (needle && text.includes(needle)) hits.push({ file, needle });
    }
  }
  return hits;
}

/** True when `text` contains none of the needles. */
export function noLeakIn(text, needles) {
  const list = Array.isArray(needles) ? needles : [needles];
  return list.every((n) => !n || !text.includes(n));
}

/** Poll until pred() returns truthy. */
export async function until(pred, ms = 10000, every = 50) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, every));
  }
}

/** Run a child process collecting stdout/stderr, feeding `input` to stdin. */
export function runCli(command, args, { input = "", env, cwd, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`cli timed out after ${timeoutMs}ms: ${args.join(" ")}`));
    }, timeoutMs);
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
