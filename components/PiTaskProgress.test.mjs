import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { I18nProvider } = await jiti.import("../hooks/useI18n.tsx");
const { AgentTasksPanel } = await jiti.import("./AgentTasksPanel.tsx");
const { PiTaskProgress } = await jiti.import("./PiTaskProgress.tsx");

function render(component, status, stale = false) {
  const task = { id: "x", kind: "pi-background-bash", title: "Timer", status, active: status === "running", startedAt: 1000, updatedAt: 11000, exitCode: status === "failed" ? 7 : undefined };
  const snapshot = { epoch: "a", revision: 4, coverage: "partial", tasks: [task] };
  const feed = new Map([["x", [{ at: 6000, text: "5s <script>" }, { at: 11000, text: "10s 50%" }]]]);
  return renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(component, { snapshot, feed, stale, mainRunning: false })));
}

test("Pi shows the latest output on the task card and keeps earlier lines in a collapsed chat log", () => {
  const card = render(AgentTasksPanel, "running");
  assert.match(card, /10s 50%[\s\S]*<progress[^>]+value="50"/);
  assert.doesNotMatch(render(AgentTasksPanel, "running", true), /<progress/);
  const chat = render(PiTaskProgress, "running");
  assert.match(chat, /<details[^>]*><summary[^>]*>.*10s 50%.*<\/summary>.*5s &lt;script&gt;.*10s 50%/);
  assert.doesNotMatch(chat, /<details open|<script>/);
});

test("Pi failures have an alert, exit code and dismiss control, unlike successful completions", () => {
  const failure = render(AgentTasksPanel, "failed");
  assert.match(failure, /role="alert".*✗.*(?:退出码|Exit code) 7.*×/);
  const success = render(AgentTasksPanel, "completed");
  assert.match(success, /✓/);
  assert.doesNotMatch(success, /role="alert"|✗/);
});
