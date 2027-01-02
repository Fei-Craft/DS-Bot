// Minimal zero-dependency MCP stdio client for driving the plugin under test.
// Speaks newline-delimited JSON-RPC 2.0, the standard MCP stdio framing.
// Also validates stdout purity: every stdout line must be one complete JSON-RPC object.
import { spawn } from "node:child_process";

export class StdioMcpClient {
  /**
   * @param {string} command executable (usually process.execPath)
   * @param {string[]} args e.g. [pathToServerEntry]
   * @param {object} opts { env, cwd }
   */
  constructor(command, args, opts = {}) {
    this.proc = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: opts.env ?? process.env,
      cwd: opts.cwd,
    });
    this.nextId = 1;
    this.pending = new Map(); // id -> { resolve, reject, timer }
    this.buffer = "";
    this.nonJsonStdout = []; // lines on stdout that are not valid JSON-RPC (protocol violations)
    this.stderrChunks = [];
    this.notifications = []; // server-initiated messages without id
    this.closed = false;
    this.exitInfo = null;

    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => this.#onStdout(chunk));
    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (chunk) => this.stderrChunks.push(chunk));
    this.proc.on("error", (err) => this.#failAll(err));
    this.proc.on("close", (code, signal) => {
      this.closed = true;
      this.exitInfo = { code, signal };
      this.#failAll(new Error(`server exited: code=${code} signal=${signal}`));
    });
  }

  #onStdout(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, "");
      this.buffer = this.buffer.slice(idx + 1);
      if (line === "") continue;
      let msg = null;
      try {
        msg = JSON.parse(line);
      } catch {
        /* not json */
      }
      if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
        this.nonJsonStdout.push(line);
        continue;
      }
      if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) {
          const err = new Error(msg.error.message ?? "MCP error");
          err.rpcError = msg.error;
          p.reject(err);
        } else {
          p.resolve(msg.result);
        }
      } else if (msg.method) {
        this.notifications.push(msg);
      }
    }
  }

  #failAll(err) {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  /** Send a JSON-RPC request and await its result. */
  request(method, params = {}, { timeoutMs = 10000 } = {}) {
    if (this.closed) return Promise.reject(new Error("server already exited"));
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`request ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(payload + "\n");
    });
  }

  /** MCP initialize handshake + initialized notification. Returns serverInfo. */
  async initialize() {
    const result = await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "gbb-test-harness", version: "0.1.0" },
    });
    // initialized notification: no id, no response expected
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    return result;
  }

  async listTools() {
    return this.request("tools/list");
  }

  async callTool(name, args = {}, opts = {}) {
    return this.request("tools/call", { name, arguments: args }, opts);
  }

  /** Extract the concatenated text of an MCP tool result's text content items. */
  static textOf(toolResult) {
    if (!toolResult || !Array.isArray(toolResult.content)) return "";
    return toolResult.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  }

  stderrText() {
    return this.stderrChunks.join("");
  }

  /** Assert-ready check: stdout carried only framed JSON-RPC. */
  stdoutViolations() {
    return this.nonJsonStdout;
  }

  async close() {
    if (this.closed) return this.exitInfo;
    try {
      this.proc.stdin.end();
    } catch {
      /* already closed */
    }
    const exited = await Promise.race([
      new Promise((r) => this.proc.once("close", (code, signal) => r({ code, signal }))),
      new Promise((r) => setTimeout(() => r(null), 3000)),
    ]);
    if (!exited) {
      this.proc.kill();
      await new Promise((r) => this.proc.once("close", (code, signal) => r({ code, signal })));
    }
    return this.exitInfo;
  }
}
