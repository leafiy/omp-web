import { engineForSession, nativeSessionId } from "./engine";

const NATIVE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** POSIX single quotes: only the quote itself needs escaping inside them. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Terminal `/resume` hides SDK-started sessions (entrypoint `sdk-*`) by design,
 * so the web offers the explicit command. The original cwd selects Claude's
 * native project directory; resuming by ID does not go through that picker.
 */
export function claudeCliResumeCommand(sessionId: string, cwd: string | undefined): string | null {
  if (engineForSession(sessionId) !== "claude" || !cwd) return null;
  const id = nativeSessionId(sessionId);
  return NATIVE_ID.test(id) ? `cd ${shellQuote(cwd)} && claude --resume ${id}` : null;
}
