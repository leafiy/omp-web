"use client";

import { useEffect, useState } from "react";
import { TaskOutcome, type ProgressFeed } from "./PiTaskProgress";
import { useI18n } from "@/hooks/useI18n";
import type { AgentTask, AgentTaskSnapshot } from "@/lib/agent-task-types";

function Elapsed({ task, stale }: { task: AgentTask; stale: boolean }) {
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!task.active || stale) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [task.active, stale]);
  if (!task.startedAt || (task.active && stale)) return null;
  return <> · {t("tasks.seconds", { count: Math.max(0, Math.floor(((task.active ? now : task.updatedAt) - task.startedAt) / 1000)) })}</>;
}

export function AgentTasksPanel({ snapshot, feed, mainRunning, stale = false, onOpen, onStop }: {
  feed?: ProgressFeed;
  snapshot: AgentTaskSnapshot | null;
  mainRunning: boolean;
  stale?: boolean;
  onOpen?: (task: AgentTask) => void;
  /** Engines with a native per-task stop control (Claude Code's stop_task). */
  onStop?: (task: AgentTask) => Promise<void> | void;
}) {
  const { t } = useI18n();
  const [stopping, setStopping] = useState<Set<string>>(() => new Set());
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
  if (!snapshot) return null;
  const tasks = snapshot.tasks.filter(task => !task.hidden && !task.ambient);
  if (!tasks.length && snapshot.coverage !== "unavailable") return null;
  // A shell launched inside an active agent is a nested detail, not a second work group.
  const active = tasks.filter(task => task.active && !tasks.some(parent => parent.id === task.parentId && parent.active)).length;
  const background = tasks.filter(task => task.kind.startsWith("pi-background-"));
  const featured = background.find(task => task.active) ?? background.reduce<AgentTask | undefined>((last, task) => !last || last.updatedAt <= task.updatedAt ? task : last, undefined);
  const latest = featured && feed?.get(featured.id)?.at(-1)?.text;
  const percent = latest?.match(/(?:^|\s)(100|\d{1,2})\s*%/);
  const failures = background.filter(task => task.status === "failed" && !dismissed.has(`${snapshot.epoch}:${task.id}`));
  const unknown = tasks.some(task => task.status === "unknown");
  const stop = (task: AgentTask) => {
    if (!onStop || stopping.has(task.id)) return;
    setStopping(current => new Set(current).add(task.id));
    void Promise.resolve(onStop(task)).finally(() => setStopping(current => { const next = new Set(current); next.delete(task.id); return next; }));
  };
  return <>
    {failures.length > 0 && <div style={{ maxHeight: 96, overflowY: "auto", marginBottom: 6 }}>
      {failures.map(task => <div role="alert" key={task.id} style={{ display: "flex", gap: 8, alignItems: "center", borderLeft: "3px solid #ef4444", background: "var(--bg-panel)", padding: 6, fontSize: 13 }}>
        <button type="button" onClick={() => onOpen?.(task)} style={{ flex: 1, textAlign: "left", overflowWrap: "anywhere", color: "var(--text)" }}>
          <TaskOutcome task={task} stale={stale} /> · {task.title}
        </button>
        <button type="button" aria-label={t("tasks.dismiss")} style={{ padding: "0 8px", color: "var(--text-muted)" }} onClick={() => setDismissed(old => new Set(old).add(`${snapshot.epoch}:${task.id}`))}>×</button>
      </div>)}
    </div>}
    <details style={{ margin: "0 auto 10px", maxWidth: 820, border: "1px solid var(--border)", borderRadius: 8, background: "var(--bg-panel)", color: "var(--text)", fontSize: 13 }}>
    <summary style={{ cursor: "pointer", padding: "10px 12px", overflowWrap: "anywhere" }}>
      <span role="status">{mainRunning ? t("tasks.mainRunning") : t("tasks.mainIdle")} · {stale ? t("tasks.disconnected") : active ? `${t("tasks.active", { count: active })}${unknown ? ` · ${t("tasks.unknown")}` : ""}` : unknown ? t("tasks.unknown") : tasks.length ? t("tasks.ended") : t("tasks.unavailable")}</span>
      {featured && <span style={{ display: "block", marginTop: 4, color: "var(--text-muted)" }}>
        {featured.title} · <TaskOutcome task={featured} stale={stale} /><Elapsed key={featured.id} task={featured} stale={stale} />
        {latest && <span style={{ display: "block", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", fontFamily: "var(--font-mono)" }}>{latest}</span>}
        {percent && featured.active && !stale && <progress aria-label={featured.title} max={100} value={Number(percent[1])} style={{ width: "100%", accentColor: "var(--accent)" }} />}
      </span>}
    </summary>
    <div style={{ padding: "0 12px 10px", maxHeight: 260, overflowY: "auto" }}>
      {snapshot.coverage !== "native" && <p style={{ color: "var(--text-muted)", margin: "0 0 8px" }}>{t("tasks.partial")}</p>}
      {tasks.map(task => {
        const nested = tasks.some(parent => parent.id === task.parentId);
        const canStop = Boolean(onStop) && task.active && !stale;
        return <div key={task.id} style={{ display: "flex", alignItems: "flex-start", gap: 8, borderTop: "1px solid var(--border)", padding: nested ? "0 0 0 14px" : 0 }}>
          <button type="button" onClick={() => onOpen?.(task)} disabled={!onOpen} aria-label={`${task.title} · ${t("tasks.conversation")}`} style={{ display: "block", flex: 1, minWidth: 0, textAlign: "left", background: "transparent", color: "inherit", border: "none", cursor: onOpen ? "pointer" : "default", padding: "7px 0", overflowWrap: "anywhere" }}>
            <div style={{ display: "flex", gap: 10, alignItems: "baseline", justifyContent: "space-between" }}>
              <span>{task.title}</span><TaskOutcome task={task} stale={stale} />
            </div>
            {feed?.get(task.id)?.at(-1)?.text}
            {task.detail && <div style={{ marginTop: 3, color: "var(--text-muted)" }}>{task.detail === "details_unavailable" ? t("tasks.noDetails") : task.detail}</div>}
          </button>
          {canStop && <button type="button" onClick={() => stop(task)} disabled={stopping.has(task.id)} title={t("tasks.stopTitle")} style={{ flexShrink: 0, margin: "6px 0", padding: "2px 8px", borderRadius: 5, border: "1px solid var(--border)", background: "var(--bg)", color: stopping.has(task.id) ? "var(--text-dim)" : "#ef4444", cursor: stopping.has(task.id) ? "default" : "pointer", fontSize: 11 }}>
            {stopping.has(task.id) ? t("tasks.stopping") : t("tasks.stop")}
          </button>}
        </div>;
      })}
    </div>
    </details>
  </>;
}
