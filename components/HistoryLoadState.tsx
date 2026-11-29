"use client";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import type { HistorySync } from "@/hooks/useAgentSession";

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** Long enough for this browser's own disk to answer, so that switching does not flash. */
const SHOW_AFTER_MS = 200;
const SLOW_AFTER_MS = 4_000;
const SYNC_NOTICE_AFTER_MS = 1_500;

/** True once `key` has stayed the same for `ms`. */
function useElapsed(ms: number, key: string | number | null): boolean {
  const [elapsed, setElapsed] = useState<{ key: string | number | null } | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setElapsed({ key }), ms);
    return () => { clearTimeout(timer); setElapsed(null); };
  }, [ms, key]);
  return elapsed !== null && elapsed.key === key;
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

const retryStyle: CSSProperties = {
  padding: "4px 12px", border: "1px solid var(--border)", borderRadius: 6,
  background: "var(--bg-panel)", color: "var(--text)", cursor: "pointer", fontSize: 12,
};

function Centered({ role, children }: { role: "status" | "alert"; children: ReactNode }) {
  return (
    <div role={role} style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 10, padding: 24, textAlign: "center", color: "var(--text-muted)" }}>
      {children}
    </div>
  );
}

/** Nothing of this conversation is known yet. Other conversations stay reachable from the sidebar. */
export function HistoryLoading({ received, onRetry, t }: { received: number; onRetry: () => void; t: Translate }) {
  const [attempt, setAttempt] = useState(0);
  const visible = useElapsed(SHOW_AFTER_MS, null);
  const slow = useElapsed(SLOW_AFTER_MS, attempt);
  return (
    <Centered role="status">
      <div style={{ visibility: visible ? "visible" : "hidden" }}>{t("chat.loadingSession")}{received > 0 ? ` ${formatBytes(received)}` : ""}</div>
      {slow && <>
        <div style={{ fontSize: 12 }}>{t("chat.loadingSlow")}</div>
        <button type="button" style={retryStyle} onClick={() => { setAttempt((n) => n + 1); onRetry(); }}>{t("chat.retryLoad")}</button>
      </>}
    </Centered>
  );
}

export function HistoryLoadError({ error, onRetry, t }: { error: string; onRetry: () => void; t: Translate }) {
  return (
    <Centered role="alert">
      <div style={{ color: "#f87171", overflowWrap: "anywhere" }}>{error}</div>
      <button type="button" style={retryStyle} onClick={onRetry}>{t("chat.retryLoad")}</button>
    </Centered>
  );
}

/** Over content that is already on screen: it may be outdated, or an action failed. */
export function HistorySyncNotice({ sync, error, onRetry, t }: { sync: HistorySync; error: string | null; onRetry: () => void; t: Translate }) {
  const late = useElapsed(SYNC_NOTICE_AFTER_MS, sync);
  const text = error ?? (sync === "failed" ? t("chat.syncFailed") : sync === "syncing" && late ? t("chat.syncing") : null);
  if (!text) return null;
  const retry = error !== null || sync === "failed";
  return (
    <div style={{ position: "absolute", left: 0, right: 0, bottom: 8, zIndex: 30, display: "flex", justifyContent: "center", padding: "0 16px", pointerEvents: "none" }}>
      <div
        role="status"
        style={{
          display: "flex", alignItems: "center", gap: 10, maxWidth: "100%", padding: "4px 12px",
          border: "1px solid var(--border)", borderRadius: 14, background: "var(--bg-panel)",
          color: error ? "#f87171" : "var(--text-muted)", fontSize: 12, pointerEvents: retry ? "auto" : "none",
        }}
      >
        <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{text}</span>
        {retry && <button type="button" onClick={onRetry} style={{ flexShrink: 0, padding: 0, border: "none", background: "none", color: "var(--accent)", cursor: "pointer", fontSize: 12 }}>{t("chat.retryLoad")}</button>}
      </div>
    </div>
  );
}
