import { randomUUID } from "node:crypto";
import type { AgentFrame, AgentProcessOptions } from "./agent-rpc-client";
import type { FollowUpNativeSession } from "./follow-up-session";
import { sessionKey } from "./engine";
import { getEngineAgentDir } from "./engine-paths";
import { openCodeMcpStatus } from "./opencode-models";
import { OpenCodeAcp } from "./opencode-acp";
import { WebSessionTranscript } from "./web-session-transcript";
import { NATIVE_IMAGE_MIME_TYPES, validateAgentImages, type Base64ImageAttachment } from "./image-attachments";
import type { AgentMessage, AssistantMessage, UserMessage } from "./types";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => v && typeof v === "object" ? v as Obj : {};

export class OpenCodeSession implements FollowUpNativeSession {
  readonly engine = "opencode";
  readonly cwd: string;
  private readonly client: OpenCodeAcp;
  private transcript?: WebSessionTranscript;
  private assistant?: AssistantMessage;
  private tools = new Map<string, string>();
  private listeners = new Set<(event: AgentFrame) => void>();
  private dialogs = new Map<string, { event: AgentFrame; finish(allow: boolean): void }>();
  private destroyed?: () => void;
  private idle?: NodeJS.Timeout;
  private closed = false;
  private stopping = false;
  private changingModel = false;

  constructor(private readonly options: AgentProcessOptions & { nativeId?: string }, private readonly changed: () => void) {
    this.cwd = options.cwd;
    this.client = new OpenCodeAcp(this.cwd, update => this.update(update), error => {
      if (this.closed) return;
      this.emit({ type: "prompt_error", errorMessage: error.message });
      this.destroy();
    }, (params, reply) => {
      const once = Array.isArray(params.options) && params.options.find(opt => obj(opt).kind === "allow_once" && typeof obj(opt).optionId === "string");
      const tool = obj(params.toolCall);
      const details = JSON.stringify(tool.rawInput ?? {});
      if (details.length > 8000) { reply(); return; }
      if (!this.assistant || this.stopping || !once || typeof tool.title !== "string" || !tool.title.trim()) { reply(); return; }
      const id = randomUUID(), allow = "仅允许这一次 / Allow once";
      const event = { type: "extension_ui_request", id, method: "select", title: `OpenCode · ${tool.title}\n${details}`, options: ["拒绝 / Deny", allow] };
      const timer = setTimeout(() => finish(false), 120_000);
      const finish = (approved: boolean) => {
        if (!this.dialogs.delete(id)) return;
        clearTimeout(timer);
        reply(approved ? once.optionId : undefined);
        this.emit({ type: "extension_ui_request", id: randomUUID(), method: "cancel", targetId: id }); this.changed();
      };
      this.dialogs.set(id, { event, finish }); this.emit(event); this.changed();
    });
  }
  get sessionId() { return sessionKey(this.engine, this.transcript?.nativeId ?? this.options.nativeId ?? ""); }
  get sessionFile() { return this.transcript?.path ?? ""; }
  isAlive() { return !this.closed && Boolean(this.transcript); }
  isRunning() { return Boolean(this.assistant) || this.changingModel; }
  hasPendingDialog() { return this.dialogs.size > 0; }
  getActiveLeafId() { return undefined; }
  async waitUntilReady() { if (!this.isAlive()) throw new Error("OpenCode session is not ready"); }
  onDestroy(fn: () => void) { this.destroyed = fn; }
  onEvent(fn: (event: AgentFrame) => void) {
    this.listeners.add(fn); for (const {event} of this.dialogs.values()) fn(event);
    return () => { this.listeners.delete(fn); };
  }
  private emit(event: AgentFrame) { for (const fn of this.listeners) { try { fn(event); } catch { /* Detached listener. */ } } }
  async start() {
    const { initialModel, thinkingLevel, nativeId, sessionFile } = this.options;
    if (thinkingLevel || initialModel && initialModel.provider !== "opencode") throw new Error("Invalid OpenCode model or thinking override");
    const dir = getEngineAgentDir(this.engine);
    const existing = sessionFile && nativeId ? new WebSessionTranscript(nativeId, this.cwd, dir, "opencode", sessionFile) : undefined;
    const id = await this.client.start(nativeId);
    if (!id || (nativeId && id !== nativeId)) throw new Error("OpenCode did not confirm the requested session");
    if (initialModel) await this.client.setModel(initialModel.modelId);
    this.transcript = existing ?? new WebSessionTranscript(id, this.cwd, dir, "opencode");
    if (this.client.model && this.client.model !== this.transcript.model) this.transcript.setModel(this.client.model);
    this.armIdle();
  }
  private armIdle() {
    clearTimeout(this.idle);
    if (!this.closed) this.idle = setTimeout(() => this.isRunning() ? this.armIdle() : this.destroy(), 600_000).unref();
  }
  private publish(message: AgentMessage) {
    this.transcript!.append(message); this.emit({ type: "message_end", message });
  }
  private update(update: Obj) {
    const message = this.assistant;
    if (!message) return; // load replays native history: never append it to the projection twice.
    const kind = update.sessionUpdate, part = obj(update.content);
    if (kind === "tool_call" && typeof update.toolCallId === "string") {
      const id = update.toolCallId, name = String(update.title ?? update.kind ?? "tool");
      if (!this.tools.has(id)) {
        this.tools.set(id, name);
        message.content.push({ type: "toolCall", toolCallId: id, toolName: name, input: obj(update.rawInput) });
        this.publish(message); this.assistant = { ...message, content: [], timestamp: Date.now() };
        this.emit({ type: "tool_execution_start", toolCallId: id, toolName: name });
      }
      if (update.status === "completed" || update.status === "failed") this.update({ ...update, sessionUpdate: "tool_call_update" });
      return;
    } else if (kind === "tool_call_update" && typeof update.toolCallId === "string") {
      const id = update.toolCallId, name = this.tools.get(id);
      if (!name || (update.status !== "completed" && update.status !== "failed")) return;
      const raw = update.rawOutput ?? update.content ?? update.status;
      this.tools.delete(id); this.emit({ type: "tool_execution_end", toolCallId: id, toolName: name });
      this.publish({ role: "toolResult", timestamp: Date.now(), toolCallId: id, toolName: name, isError: update.status === "failed", content: [{ type: "text", text: (typeof raw === "string" ? raw : JSON.stringify(raw)).slice(0, 64000) }] });
      return;
    } else if ((kind === "agent_message_chunk" || kind === "agent_thought_chunk") && part.type === "text" && typeof part.text === "string") {
      const last = message.content.at(-1);
      if (kind === "agent_message_chunk") {
        if (last?.type === "text") last.text += part.text; else message.content.push({ type: "text", text: part.text });
      } else if (last?.type === "thinking") last.thinking += part.text; else message.content.push({ type: "thinking", thinking: part.text });
    } else return;
    this.emit({ type: "message_update", message });
  }
  private cancelDialogs() { for (const dialog of this.dialogs.values()) dialog.finish(false); }
  private finish(reason: string, error?: string) {
    if (!this.assistant) return;
    const message = this.assistant; this.assistant = undefined; this.stopping = false; this.cancelDialogs();
    message.stopReason = reason; if (error) message.errorMessage = error;
    try {
      for (const [id, name] of this.tools) this.emit({ type: "tool_execution_end", toolCallId: id, toolName: name });
      this.tools.clear();
      if (message.content.length || error) this.publish(message);
    }
    catch (err) { error = String(err); }
    if (error) this.emit({ type: "prompt_error", errorMessage: error });
    this.emit({ type: "agent_end" }); this.emit({ type: "prompt_done" }); this.emit({ type: "agent_settled" }); this.changed(); this.armIdle();
  }
  async send(command: Obj): Promise<unknown> {
    await this.waitUntilReady(); this.armIdle();
    const transcript = this.transcript!;
    switch (command.type) {
      case "get_state": return { sessionId: this.sessionId, sessionFile: this.sessionFile, engine: this.engine, sessionName: transcript.name, model: this.client.model ? { provider: "opencode", id: this.client.model } : undefined, isStreaming: !!this.assistant, isPromptRunning: !!this.assistant, isSettled: !this.isRunning(), contextUsage: null };
      case "get_mcp_status": return { servers: await openCodeMcpStatus(this.cwd) };
      case "get_commands": return { commands: [] };
      case "get_tools": return [];
      case "get_available_thinking_levels": return { levels: [] };
      case "get_session_stats": return { sessionId: this.sessionId, contextUsage: null };
      case "get_messages": return { messages: transcript.getMessages() };
      case "get_last_assistant_text": { const m = transcript.getMessages().findLast(m => m.role === "assistant"); return { text: m?.role === "assistant" ? m.content.filter(p => p.type === "text").map(p => p.text).join("\n") : "" }; }
      case "set_session_name": if (typeof command.name !== "string") throw new Error("Invalid name"); transcript.rename(command.name.trim()); this.changed(); return null;
      case "set_model": {
        if (this.isRunning() || command.provider !== "opencode" || typeof command.modelId !== "string") throw new Error("Cannot switch OpenCode model");
        this.changingModel = true;
        try { await this.client.setModel(command.modelId); transcript.setModel(command.modelId); return { provider: "opencode", id: command.modelId }; } finally { this.changingModel = false; }
      }
      case "extension_ui_response": this.dialogs.get(String(command.id))?.finish(!command.cancelled && command.value === "仅允许这一次 / Allow once"); return null;
      case "abort": if (this.assistant) { this.stopping = true; this.cancelDialogs(); this.client.cancel(); } return null;
      case "prompt": {
        if (this.isRunning() || typeof command.message !== "string") throw new Error("OpenCode is busy or prompt is invalid");
        const invalid = validateAgentImages(command.images); if (invalid) throw new Error(invalid);
        const images = (command.images ?? []) as Base64ImageAttachment[];
        if (images.some(i => !NATIVE_IMAGE_MIME_TYPES.includes(i.mimeType))) throw new Error("Unsupported OpenCode image type");
        if (images.length && !this.client.supportsImages) throw new Error("This OpenCode version does not accept images");
        const message: UserMessage = { role: "user", timestamp: Date.now(), content: [{ type: "text", text: command.message }, ...images.map(i => ({ type: "image" as const, source: { type: "base64" as const, media_type: i.mimeType, data: i.data } }))] };
        transcript.append(message);
        this.assistant = { role: "assistant", content: [], provider: "opencode", model: this.client.model ?? "", timestamp: Date.now() };
        this.emit({ type: "agent_start" }); this.emit({ type: "message_end", message }); this.changed();
        void this.client.prompt(command.message, images).then(result => this.finish(result.stopReason === "cancelled" ? "aborted" : String(result.stopReason ?? "stop")), err => this.finish("error", String(err)));
        return null;
      }
      default: throw new Error(`Unsupported OpenCode command: ${String(command.type)}`);
    }
  }
  async generateSessionTitle(): Promise<string> { throw new Error("OpenCode web auto-title is not supported"); }
  destroy() {
    if (this.closed) return; this.closed = true; clearTimeout(this.idle); this.cancelDialogs();
    this.client.close(); this.finish("aborted"); this.destroyed?.(); this.changed();
  }
  async shutdown() { this.destroy(); }
}
