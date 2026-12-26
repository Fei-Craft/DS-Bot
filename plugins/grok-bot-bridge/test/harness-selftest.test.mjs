// Harness self-test: proves the fake webhook and the MCP stdio client work,
// so failures in the real suites mean the plugin under test, not the harness.
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startFakeWebhook } from "./harness/fake-webhook.mjs";
import { StdioMcpClient } from "./harness/mcp-stdio-client.mjs";
import { findLeaks, noLeakIn, runCli, until } from "./harness/helpers.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeServerEntry = path.join(here, "harness", "fake-mcp-server.mjs");

test("fake webhook records auth/body and switches modes", async () => {
  const fake = await startFakeWebhook();
  try {
    const res = await fetch(fake.url, {
      method: "POST",
      headers: { Authorization: "Bearer test-key-selftest", "Content-Type": "application/json" },
      body: JSON.stringify({ event: "ping", n: 1 }),
    });
    assert.equal(res.status, 200);
    assert.equal(fake.count(), 1);
    assert.equal(fake.state.received[0].auth, "Bearer test-key-selftest");
    assert.equal(fake.state.received[0].body.event, "ping");

    fake.state.mode = "500";
    const r2 = await fetch(fake.url, { method: "POST", body: "{}" });
    assert.equal(r2.status, 500);

    fake.state.mode = "flaky";
    fake.state.flakyFails = 2;
    assert.equal((await fetch(fake.url, { method: "POST", body: "{}" })).status, 500);
    assert.equal((await fetch(fake.url, { method: "POST", body: "{}" })).status, 500);
    assert.equal((await fetch(fake.url, { method: "POST", body: "{}" })).status, 200);

    fake.reset();
    assert.equal(fake.count(), 0);
  } finally {
    await fake.close();
  }
});

test("mcp stdio client does the handshake and tool call over ndjson", async () => {
  const client = new StdioMcpClient(process.execPath, [fakeServerEntry]);
  try {
    const init = await client.initialize();
    assert.equal(init.serverInfo.name, "fake-mcp");
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), ["echo"]);
    const result = await client.callTool("echo", { text: "hello 世界" });
    assert.equal(StdioMcpClient.textOf(result), "hello 世界");
    assert.deepEqual(client.stdoutViolations(), []);
  } finally {
    await client.close();
  }
});

test("mcp client flags non-JSON-RPC stdout noise as a violation", async () => {
  const noisy = new StdioMcpClient(process.execPath, [
    "-e",
    'console.log("noisy log line");process.stdin.resume()',
  ]);
  try {
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(noisy.stdoutViolations(), ["noisy log line"]);
  } finally {
    await noisy.close();
  }
});

test("runCli feeds stdin and collects output; helpers scan leaks", async () => {
  const r = await runCli(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { input: "pipe-test\n" });
  assert.equal(r.stdout.trim(), "pipe-test");

  const fs = await import("node:fs");
  const os = await import("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gbb-leaktest-"));
  fs.writeFileSync(path.join(dir, "clean.txt"), "nothing here");
  assert.equal(findLeaks(dir, ["secret-needle"]).length, 0);
  fs.writeFileSync(path.join(dir, "dirty.txt"), "has secret-needle inside");
  assert.equal(findLeaks(dir, ["secret-needle"]).length, 1);
  assert.ok(noLeakIn("clean text", ["secret-needle"]));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("until polls until truthy", async () => {
  let n = 0;
  const v = await until(() => (++n >= 3 ? n : null), 2000, 10);
  assert.equal(v, 3);
});
