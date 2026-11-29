import { createHash } from "node:crypto";
import type { SessionContext } from "./types";
import { HISTORY_WINDOW_MAX_CHARS, HISTORY_WINDOW_MAX_TURNS } from "./history-page";
import { HISTORY_FORMAT, turnRanges } from "./history-turns";

type HistoryFile = { file: string; size: number };
type Context = Pick<SessionContext, "messages" | "entryIds">;

function hashIds(ids: string[]): string {
  return createHash("sha256").update([HISTORY_FORMAT, ...ids].join("\n")).digest("hex").slice(0, 32);
}

/**
 * Names the window a browser holds: the file, where the window starts, how many
 * messages it has, and every entry up to its end. Opaque to the browser.
 */
export function historyCursor(context: Context, start: number, file: HistoryFile): string {
  const count = context.entryIds.length - start;
  return [file.file, file.size, start, count, hashIds(context.entryIds)].join(".");
}

/**
 * The messages appended after a browser's window, or null when it needs a whole
 * window again: the file was replaced or shortened, the branch, compaction or
 * folding before the window's end changed, or the window has grown too large.
 * Entries are append-only, so equal IDs in the same growing file are equal content.
 */
export function historyDelta(context: Context, cursor: string | null, file: HistoryFile): { start: number; from: number } | null {
  const match = /^([0-9a-f]{16})\.(\d{1,15})\.(\d{1,9})\.(\d{1,9})\.([0-9a-f]{32})$/.exec(cursor ?? "");
  if (!match) return null;
  const start = Number(match[3]), count = Number(match[4]), from = start + count;
  if (match[1] !== file.file || file.size < Number(match[2])) return null;
  if (count < 1 || from > context.entryIds.length) return null;
  if (hashIds(context.entryIds.slice(0, from)) !== match[5]) return null;
  const window = context.messages.slice(start), ranges = turnRanges(window);
  // The newest turn is always held whole, whatever its size. With older turns in
  // the window, leave some room before folding them again.
  if (ranges.length > 1) {
    if (ranges.length > HISTORY_WINDOW_MAX_TURNS * 2) return null;
    let chars = 0;
    for (const message of window) {
      chars += JSON.stringify(message).length;
      if (chars > HISTORY_WINDOW_MAX_CHARS * 2) return null;
    }
  }
  return { start, from };
}
