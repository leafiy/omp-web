import type { WebMcpServer } from "./claude-mcp";
import type { CodexTransport } from "./codex-rpc-client";

const obj = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const status = (v: unknown): WebMcpServer["status"] => {
  switch (v) {
    case "ready": case "connected": return "connected";
    case "failed": case "disconnected": case "cancelled": case "errored": case "error": return "failed";
    case "disabled": return "disabled";
    case "notStarted": case "starting": case "connecting": case "pending": return "pending";
    case "authenticationRequired": case "needs_auth": case "needs-auth": case "needs_client_registration": return "needs-auth";
    default: return "unknown";
  }
};
function toolNames(names: unknown[]): WebMcpServer["tools"] {
  return names.slice(0, 200).flatMap(name => typeof name === "string" ? [{ name: name.slice(0, 200) }] : []);
}
/** Only known presentation fields cross the browser boundary; never forward native diagnostics/config. */
export function nativeMcpRows(data: unknown): WebMcpServer[] {
  if (!Array.isArray(data)) throw new Error("Invalid native MCP server list");
  return data.map(item => {
    const s = obj(item);
    if (typeof s.name !== "string" || !s.name) throw new Error("Invalid native MCP server name");
    return { name: s.name, status: status(typeof s.status === "string" ? s.status : obj(s.status).status), tools: toolNames(Array.isArray(s.tools) ? s.tools : []) };
  });
}

export async function codexMcpStatus(client: CodexTransport, threadId: string): Promise<WebMcpServer[]> {
  const servers: WebMcpServer[] = [], seen = new Set<string>();
  let cursor: string | undefined;
  for (let i = 0; i < 100; i++) {
    const page = await client.request("mcpServerStatus/list", { threadId, limit: 100, ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(page.data)) throw new Error("Invalid Codex MCP catalog");
    for (const row of page.data) {
      const s = obj(row), tools = toolNames(Object.keys(obj(s.tools)));
      if (typeof s.name !== "string") throw new Error("Invalid Codex MCP server");
      // OAuth method is NOT connection health. Older servers may omit runtimeStatus.
      servers.push({ name: s.name, tools, status: status(typeof s.runtimeStatus === "string" ? s.runtimeStatus : obj(s.runtimeStatus).type ?? obj(s.runtimeStatus).status) });
    }
    if (page.nextCursor == null) return servers;
    if (typeof page.nextCursor !== "string" || !page.nextCursor || seen.has(page.nextCursor)) break;
    seen.add(cursor = page.nextCursor);
  }
  throw new Error("Invalid Codex MCP pagination");
}

/** Pi's built-in /mcp notification, never its config or indented error details. */
export function piMcpStatus(message: unknown): WebMcpServer[] | undefined {
  if (typeof message !== "string") return;
  if (message.startsWith("No MCP servers configured. Add them to ")) return [];
  const rows: WebMcpServer[] = [];
  for (const line of message.split("\n")) {
    if (/^\s|^config error:|^overridden:/.test(line)) continue;
    const match = /^([^:\r\n]+): (connected|failed|error|starting|connecting|disabled|disconnected|needs sign-in)(?:, [^\n]*)? \([^()]*\)$/.exec(line);
    if (match) {
      const count = /: connected, (\d+) tools \(/.exec(line);
      rows.push({ name: match[1], status: match[2] === "needs sign-in" ? "needs-auth" : status(match[2]), tools: [], ...(count ? { toolCount: Number(count[1]) } : {}) });
    }
    else return undefined;
  }
  return rows.length ? rows : undefined;
}
