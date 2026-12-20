"use client";

import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { AgentTask, AgentTaskSnapshot, TaskProgressLine } from "@/lib/agent-task-types";

export type ProgressFeed = Map<string, TaskProgressLine[]>;

// Only fetch the compact, session-scoped tail, never a transcript or command.
// A replay of the same revision needs no request; a terminal edge always gets
// the final tail even when output was coalesced just before completion.
export function usePiProgress(sessionId: string | undefined, snapshot: AgentTaskSnapshot | null) {
  const scope = `${sessionId}:${snapshot?.epoch}`;
  const [feed, setFeed] = useState<{ scope: string; lines: ProgressFeed }>({ scope, lines: new Map() });
  const requests = useRef(new Map<string, { key: string; controller: AbortController }>());
  useEffect(() => {
    const cache = requests.current;
    return () => { for (const entry of cache.values()) entry.controller.abort(); cache.clear(); };
  }, [scope]);
  useEffect(() => {
    if (!sessionId || !snapshot) return;
    const cache = requests.current;
    const jobs = snapshot.tasks.filter(task => task.progressRevision);
    const selected = jobs.filter((task, index) => task.active || index >= jobs.length - 8);
    for (const [id, entry] of cache) if (!selected.some(task => task.id === id)) {
      entry.controller.abort(); cache.delete(id);
    }
    for (const task of selected) {
      const key = `${task.startedAt}:${task.progressRevision}:${task.status}`;
      const previous = cache.get(task.id);
      if (previous?.key === key) continue;
      previous?.controller.abort();
      const controller = new AbortController();
      cache.set(task.id, { key, controller });
      void fetch(`/api/agent/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(task.id)}?progress=1`, { cache: "no-store", signal: controller.signal })
        .then(response => { if (!response.ok) throw new Error(); return response.json(); })
        .then(data => {
          if (controller.signal.aborted || data.id !== task.id || data.startedAt !== task.startedAt || !Array.isArray(data.progress)) return;
          setFeed(old => {
            const lines = new Map(old.scope === scope ? old.lines : []);
            for (const id of lines.keys()) if (!cache.has(id)) lines.delete(id);
            lines.set(task.id, data.progress);
            return { scope, lines };
          });
        })
        .catch(() => { if (!controller.signal.aborted) cache.delete(task.id); });
    }
  }, [scope, sessionId, snapshot]);
  return feed.scope === scope ? feed.lines : undefined;
}

export function TaskOutcome({ task, stale }: { task: AgentTask; stale: boolean }) {
  const { t } = useI18n();
  const status = stale && task.active ? "unknown" : task.status;
  const failed = status === "failed", done = status === "completed";
  return <strong style={{ color: failed ? "#ef4444" : done ? "#16a34a" : status === "running" ? "var(--accent)" : "var(--text-muted)" }}>
    {failed ? "✗ " : done ? "✓ " : ""}{t(`tasks.${status}`)}
    {failed && task.exitCode !== undefined && ` · ${t("tasks.exitCode", { code: task.exitCode })}`}
  </strong>;
}

export function PiTaskProgress({ snapshot, feed, stale }: { snapshot: AgentTaskSnapshot | null; feed?: ProgressFeed; stale: boolean }) {
  const { t } = useI18n();
  if (!snapshot || !feed?.size) return null;
  return snapshot.tasks.map(task => {
    const lines = feed.get(task.id);
    if (!lines?.length) return null;
    return <details key={`${snapshot.epoch}:${task.id}`} style={{ margin: "8px 0", fontSize: 13, color: "var(--text-muted)", overflowWrap: "anywhere" }}>
      <summary style={{ cursor: "pointer" }}>
        {t("tasks.progress")} · {task.title} · <TaskOutcome task={task} stale={stale} />
        <span role="status" style={{ display: "block", fontFamily: "var(--font-mono)" }}>{lines.at(-1)?.text}</span>
      </summary>
      <ol style={{ listStyle: "none", margin: "6px 0", padding: 8, background: "var(--bg-panel)", maxHeight: 220, overflow: "auto", fontFamily: "var(--font-mono)" }}>
        {lines.map(({ at, text }, index) => <li key={`${at}:${index}`}><time>{new Date(at).toLocaleTimeString()}</time>　{text}</li>)}
      </ol>
    </details>;
  });
}
