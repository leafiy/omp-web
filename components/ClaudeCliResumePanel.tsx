"use client";

import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { copyText } from "@/lib/clipboard";

function selectAll(element: HTMLElement | null): void {
  const selection = window.getSelection();
  if (element && selection) selection.selectAllChildren(element);
}

/**
 * Terminal `/resume` hides SDK-started sessions, so this shows the explicit
 * command. It is selected on open: plain-HTTP pages may refuse clipboard
 * writes, and Ctrl+C / long-press still copies the selection. Key it by
 * command so another conversation starts with fresh copy feedback.
 */
export function ClaudeCliResumePanel({ command }: { command: string }) {
  const { t } = useI18n();
  const codeRef = useRef<HTMLElement>(null);
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const select = () => selectAll(codeRef.current);

  useEffect(() => {
    selectAll(codeRef.current);
    return () => { if (timer.current) clearTimeout(timer.current); };
  }, []);

  const copy = () => {
    if (timer.current) clearTimeout(timer.current);
    copyText(command).then(() => {
      setState("copied");
      timer.current = setTimeout(() => setState("idle"), 1400);
    }, () => setState("failed")).finally(select);
  };

  return (
    <div style={{ background: "var(--bg-panel)", borderBottom: "1px solid var(--border)", boxShadow: "0 10px 28px rgba(0,0,0,0.10)", padding: "12px 16px", fontSize: 12 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
        <span style={{ color: "var(--text)", fontWeight: 600 }}>{t("cliResume.title")}</span>
        <button
          type="button"
          onClick={copy}
          style={{ padding: "2px 10px", borderRadius: 5, border: "1px solid var(--border)", background: "var(--bg)", color: state === "copied" ? "var(--accent)" : "var(--text-muted)", cursor: "pointer", fontSize: 11, flexShrink: 0 }}
        >
          {t(state === "copied" ? "session.copied" : "cliResume.copy")}
        </button>
      </div>
      <div style={{ color: "var(--text-muted)", marginBottom: 8, lineHeight: 1.5 }}>{t("cliResume.hint")}</div>
      <code
        ref={codeRef}
        onClick={select}
        style={{ display: "block", padding: "8px 10px", borderRadius: 6, border: "1px solid var(--border)", background: "var(--bg)", color: "var(--text)", fontFamily: "var(--font-mono)", fontSize: 12, lineHeight: 1.5, overflowWrap: "anywhere", whiteSpace: "pre-wrap", userSelect: "all", WebkitUserSelect: "all", cursor: "text" }}
      >
        {command}
      </code>
      {state === "failed" && <div role="alert" style={{ color: "#d97706", marginTop: 8 }}>{t("cliResume.copyFailed")}</div>}
    </div>
  );
}
