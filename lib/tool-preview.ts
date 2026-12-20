function previewValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") return JSON.stringify(value) ?? "";
  return String(value);
}

function compactPreview(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 120);
}

type PreviewBlock = { toolName: string; input: Record<string, unknown> };
export type AskHistoryRow = { question: string; header?: string; answers: string[] };

/** Only replace a result when every answer can be paired without losing data. */
export function getAskHistory(block: PreviewBlock, resultText?: string | null): AskHistoryRow[] | null {
  if (block.toolName !== "ask" && block.toolName !== "AskUserQuestion") return null;
  const questions = block.input?.questions;
  if (!Array.isArray(questions) || !questions.length) return null;
  let data: unknown = block.input.answers;
  if (resultText?.trim() && resultText.trim() !== "(no output)") {
    try { data = JSON.parse(resultText); } catch { return null; }
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const entries = new Map(Object.entries(data));
  const rows: AskHistoryRow[] = [];
  for (const item of questions) {
    const question = item?.question;
    if (typeof question !== "string" || !question.trim() || !entries.has(question)) return null;
    const value = entries.get(question);
    const answers = Array.isArray(value) ? value : [value];
    if (!answers.length || !answers.every(answer => typeof answer === "string" && answer.trim())) return null;
    rows.push({ question, header: typeof item.header === "string" ? item.header.trim() : undefined, answers });
    entries.delete(question);
  }
  return entries.size ? null : rows;
}

/** Display-only summary shared by live and historical tool calls. */
export function getToolPreview(
  block: PreviewBlock,
  resultText?: string | null,
  askHistory = getAskHistory(block, resultText),
): string {
  const input = block.input;
  if (!input || typeof input !== "object") return "";

  if (askHistory) {
    return compactPreview(askHistory.map(({ header, question, answers }) =>
      `${header || question} → ${answers.join(" / ")}`).join(" · "));
  }

  // Claude Code's TodoWrite: progress, not the raw todo array.
  if (block.toolName === "TodoWrite" && Array.isArray(input.todos)) {
    const todos = input.todos.filter((todo): todo is Record<string, unknown> => Boolean(todo) && typeof todo === "object");
    const done = todos.filter((todo) => todo.status === "completed").length;
    const active = todos.find((todo) => todo.status === "in_progress");
    const label = active && (typeof active.activeForm === "string" ? active.activeForm : typeof active.content === "string" ? active.content : "");
    if (todos.length) return compactPreview(`${done}/${todos.length} done${label ? ` · ${label}` : ""}`);
  }
  // OMP's todo tool: the operation and its target, not just the op keyword.
  if (block.toolName === "todo" && typeof input.op === "string") {
    const target = typeof input.task === "string" ? input.task : typeof input.phase === "string" ? input.phase : "";
    return compactPreview(`${input.op}${target ? ` · ${target}` : ""}`);
  }

  if (block.toolName === "AskUserQuestion" || (block.toolName === "ask" && Array.isArray(input.questions))) {
    if (resultText?.trim() && resultText.trim() !== "(no output)") {
      return compactPreview(resultText);
    }
    if (input.answers && typeof input.answers === "object" && !Array.isArray(input.answers)) {
      const answers = Object.entries(input.answers)
        .map(([question, answer]) => `${question} → ${previewValue(answer)}`);
      if (answers.length) return compactPreview(answers.join(" · "));
    }
    if (Array.isArray(input.questions)) {
      const questions = input.questions.flatMap((item: unknown) => {
        if (!item || typeof item !== "object") return [];
        const question = "question" in item ? item.question : undefined;
        return typeof question === "string" && question.trim() ? [question] : [];
      });
      if (questions.length) return compactPreview(questions.join(" · "));
    }
  }

  // Preserve common tool summaries; never coerce structured input to [object Object].
  for (const key of ["command", "path", "file_path", "pattern", "query"]) {
    if (key in input) return previewValue(input[key]).slice(0, 120);
  }
  const keys = Object.keys(input);
  return keys.length ? previewValue(input[keys[0]]).slice(0, 120) : "";
}
