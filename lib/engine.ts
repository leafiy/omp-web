export type AgentEngine = "omp" | "pi" | "claude" | "codex" | "opencode";

export function engineLabel(engine: AgentEngine): string {
  return engine === "opencode" ? "OpenCode" : engine === "codex" ? "Codex CLI" : engine === "claude" ? "Claude Code" : engine === "pi" ? "Pi" : "OMP";
}

/** Compact engine tag for dense lists such as the session sidebar. */
export function engineShortLabel(engine: AgentEngine): string {
  return engine === "opencode" ? "OC" : engine === "codex" ? "CX" : engine === "claude" ? "CC" : engine === "pi" ? "Pi" : "OMP";
}

/** Older clients and existing unqualified session links keep using OMP. */
export function parseEngine(value: unknown): AgentEngine {
  if (value === undefined || value === null || value === "omp") return "omp";
  if (value === "pi" || value === "claude" || value === "codex" || value === "opencode") return value;
  throw new Error("Unknown agent engine; expected omp, pi, claude, codex or opencode");
}

/** Pi IDs are namespaced in the web API only; native JSONL files are unchanged. */
export function engineForSession(sessionId: string): AgentEngine {
  return sessionId.startsWith("opencode:") ? "opencode" : sessionId.startsWith("codex:") ? "codex" : sessionId.startsWith("claude:") ? "claude" : sessionId.startsWith("pi:") ? "pi" : "omp";
}

export function nativeSessionId(sessionId: string): string {
  const engine = engineForSession(sessionId);
  return engine === "omp" ? sessionId : sessionId.slice(engine.length + 1);
}

export function sessionKey(engine: AgentEngine, nativeId: string): string {
  return engine === "omp" ? nativeId : `${engine}:${nativeId}`;
}

/** These web commands control one conversation's runtime, never a model prompt. */
export function chatRuntimeCommand(engine: AgentEngine): "reload" | "restart" | undefined {
  return engine === "pi" ? "reload" : engine === "claude" ? "restart" : undefined;
}

/** Initial CC/Codex adapters expose basic chat, not OMP/Pi's extended controls. */
export function supportsExtendedChat(engine: AgentEngine): boolean { return engine === "omp" || engine === "pi"; }

/** Deletion has its own native-store support; it does not imply Fork/navigation. */
export function supportsSessionDeletion(engine: AgentEngine): boolean { return engine !== "codex" && engine !== "opencode"; }

/** OMP/Pi export natively; Claude Code renders its read-only web projection. */
export function supportsHtmlExport(engine: AgentEngine): boolean { return engine !== "codex" && engine !== "opencode"; }

/** Message Fork: OMP branch, Pi fork, Claude Code forkSession before the chosen user entry. */
export function supportsMessageFork(engine: AgentEngine): boolean { return engine !== "codex" && engine !== "opencode"; }

/** Per-task stop: Claude Code `stopTask`, OMP `cancel_subagent`. Pi RPC has no task control. */
export function supportsTaskStop(engine: AgentEngine): boolean { return engine === "claude" || engine === "omp"; }
