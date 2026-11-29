/**
 * Native state as sent to a browser. Pages read it every few seconds, so it
 * leaves out the tool schemas (the browser never reads them) and, unless asked
 * for, the system prompt: together they can be most of the traffic on a slow
 * connection.
 */
export function browserAgentState(state: unknown, includeSystemPrompt = false): unknown {
  if (!state || typeof state !== "object" || Array.isArray(state)) return state;
  const result: Record<string, unknown> = { ...state };
  delete result.dumpTools;
  if (!includeSystemPrompt) delete result.systemPrompt;
  return result;
}
