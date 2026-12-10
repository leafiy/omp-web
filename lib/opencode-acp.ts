import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { isAbsolute } from "node:path";
import { getAgentExecutable } from "./agent-executable";
import type { Base64ImageAttachment } from "./image-attachments";
import { nativeAgentEnvironment } from "./native-agent-environment";

type Obj = Record<string, unknown>;
const record = (value: unknown): value is Obj => !!value && typeof value === "object" && !Array.isArray(value);
const MAX_LINE = 64 * 1024 * 1024;

type Permission = (params: Obj, finish: (optionId?: string) => void) => void;

/** One local ACP process per web conversation. No filesystem or terminal client capabilities. */
export class OpenCodeAcp {
  private child?: ChildProcessWithoutNullStreams;
  private ended = false;
  private sessionId?: string;
  private busy = false;
  private ready = false;
  private serial = 0;
  private pending = new Map<number, { resolve(value: Obj): void; reject(error: Error): void; timer?: NodeJS.Timeout }>();
  model?: string;
  private modelConfigId?: string;
  private readModelOptions(value: unknown) {
    if (!Array.isArray(value)) return;
    const option = value.find(o => record(o) && o.category === "model" && o.type === "select" && typeof o.id === "string");
    if (option && typeof option.currentValue === "string") { this.modelConfigId = option.id; this.model = option.currentValue; }
  }
  supportsImages = false;
  constructor(private readonly cwd: string, private readonly update: (update: Obj) => void, private readonly onClose: (error: Error) => void, private readonly permission: Permission) {}

  async start(existingId?: string) {
    if (this.child || this.ended || !isAbsolute(this.cwd)) throw new Error("OpenCode requires a fresh transport and absolute cwd");
    try {
      const child = this.child = spawn(getAgentExecutable("opencode"), ["acp"], { cwd: this.cwd, env: nativeAgentEnvironment(), stdio: "pipe", shell: false, detached: process.platform !== "win32" });
      child.stderr.resume();
      child.on("error", error => this.close(error));
      child.stdin.on("error", error => this.close(error));
      child.once("close", () => this.close(new Error("OpenCode exited")));
      let parts: Buffer[] = [], size = 0;
      child.stdout.on("data", (chunk: Buffer) => {
        try {
          let start = 0;
          while (start < chunk.length && !this.ended) {
            const lf = chunk.indexOf(10, start), end = lf < 0 ? chunk.length : lf;
            size += end - start;
            if (size > MAX_LINE) throw new Error("OpenCode ACP record exceeds size limit");
            if (end !== start) parts.push(chunk.subarray(start, end));
            if (lf < 0) break;
            if (size) this.receive(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(parts, size))));
            parts = []; size = 0; start = lf + 1;
          }
        } catch { this.close(new Error("Invalid OpenCode ACP stream")); }
      });
      child.stdout.on("end", () => this.close(new Error("OpenCode ACP stream ended")));
      const hello = await this.request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "omp-web", version: "0.1.0" } });
      if (hello.protocolVersion !== 1) throw new Error("Unsupported OpenCode ACP protocol version");
      const caps = hello.agentCapabilities;
      this.supportsImages = record(caps) && record(caps.promptCapabilities) && caps.promptCapabilities.image === true;
      const params = { cwd: this.cwd, mcpServers: [] };
      let result: Obj;
      if (existingId !== undefined) {
        if (!existingId || !record(hello.agentCapabilities) || !hello.agentCapabilities.loadSession) throw new Error("OpenCode cannot load this session");
        this.sessionId = existingId; // load replays session/update before its response
        result = await this.request("session/load", { ...params, sessionId: existingId });
        if (result.sessionId !== undefined && result.sessionId !== existingId) throw new Error("OpenCode loaded a different session");
      } else {
        result = await this.request("session/new", params);
        if (typeof result.sessionId !== "string" || !result.sessionId) throw new Error("OpenCode did not return a session ID");
        this.sessionId = result.sessionId;
      }
      if (this.ended) throw new Error("OpenCode exited during startup");
      if (record(result.models) && typeof result.models.currentModelId === "string") this.model = result.models.currentModelId;
      this.readModelOptions(result.configOptions);
      this.ready = true;
      return this.sessionId;
    } catch (error) { this.close(error instanceof Error ? error : new Error("OpenCode startup failed")); throw error; }
  }

  async setModel(modelId: string) {
    if (this.modelConfigId) {
      const result = await this.request("session/set_config_option", { sessionId: this.sessionId, configId: this.modelConfigId, value: modelId });
      this.readModelOptions(result.configOptions);
      if (this.model !== modelId) throw new Error("OpenCode did not confirm this model selection");
    } else {
      await this.request("session/set_model", { sessionId: this.sessionId, modelId });
      this.model = modelId;
    }
  }
  async prompt(text: string, images: Base64ImageAttachment[] = []) {
    if (!this.ready || !this.sessionId || this.ended || this.busy) throw new Error("OpenCode session is not ready for a prompt");
    this.busy = true;
    try { return await this.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text }, ...images.map(({ mimeType, data }) => ({ type: "image", mimeType, data }))] }); }
    finally { this.busy = false; }
  }
  cancel() {
    if (!this.busy) throw new Error("No active OpenCode prompt");
    this.send({ method: "session/cancel", params: { sessionId: this.sessionId } });
  }
  private receive(frame: unknown) {
    if (!record(frame) || frame.jsonrpc !== "2.0") throw new Error("Invalid ACP frame");
    if (typeof frame.method === "string") {
      if (frame.id !== undefined) {
        if (frame.method === "session/request_permission") {
          const finish = (optionId?: string) => { if (!this.ended) this.send({ id: frame.id, result: { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } } }); };
          if (this.busy && record(frame.params) && frame.params.sessionId === this.sessionId) this.permission(frame.params, finish);
          else finish();
        } else this.send({ id: frame.id, error: { code: -32601, message: "Unsupported ACP client method" } });
      } else if (frame.method === "session/update" && record(frame.params) && this.sessionId && frame.params.sessionId === this.sessionId && record(frame.params.update)) this.update(frame.params.update);
      return;
    }
    if (typeof frame.id !== "number") return;
    const waiter = this.pending.get(frame.id);
    if (!waiter) return;
    this.pending.delete(frame.id); clearTimeout(waiter.timer);
    if (record(frame.result)) waiter.resolve(frame.result);
    else waiter.reject(new Error(record(frame.error) && typeof frame.error.message === "string" ? frame.error.message : "OpenCode ACP request failed"));
  }
  private send(frame: Obj) {
    if (!this.child || this.ended) throw new Error("OpenCode transport is closed");
    const line = JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n";
    if (Buffer.byteLength(line) > MAX_LINE) throw new Error("OpenCode request exceeds size limit");
    this.child.stdin.write(line);
  }
  private request(method: string, params: Obj): Promise<Obj> {
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = method === "session/prompt" ? undefined : setTimeout(() => this.close(new Error(`OpenCode ${method} timed out`)), 60_000);
      this.pending.set(id, { resolve, reject, timer });
      try { this.send({ id, method, params }); } catch (error) { this.pending.delete(id); clearTimeout(timer); reject(error); }
    });
  }
  close(error = new Error("OpenCode session closed")) {
    if (this.ended) return;
    this.ended = true;
    for (const waiter of this.pending.values()) { clearTimeout(waiter.timer); waiter.reject(error); }
    this.pending.clear();
    const child = this.child;
    if (child?.pid) {
      const kill = (signal: NodeJS.Signals) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        try { if (process.platform === "win32") child.kill(signal); else process.kill(-child.pid!, signal); } catch { /* Already exited. */ }
      };
      kill("SIGTERM"); const timer = setTimeout(() => kill("SIGKILL"), 2000); timer.unref();
      child.once("close", () => clearTimeout(timer));
    }
    this.onClose(error);
  }
}
