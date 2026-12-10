import { discoverAgent } from "@/lib/agent-executable";
import { ensureAskDir } from "@/lib/claude-ask";
import { engineLabel, type AgentEngine } from "@/lib/engine";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET() {
  const engines = (["omp", "pi", "claude", "codex", "opencode"] as AgentEngine[]).map((engine) => ({ ...discoverAgent(engine), label: engineLabel(engine) }));
  // Q&A conversations are the Claude sessions of this directory.
  let askDir: string | null = null;
  try { askDir = ensureAskDir(); }
  catch (error) { console.error("Q&A directory is unavailable:", error); }
  return Response.json({ engines, askDir }, { headers: { "Cache-Control": "no-store" } });
}
