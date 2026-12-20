import type { AskQuestion, ExtensionUiRequest } from "./types";

// Both native protocols use the question as the answer key. Reject ambiguous
// questions or options instead of silently replacing one answer with another.
export function askQuestions(raw: unknown): AskQuestion[] | undefined {
  if (!Array.isArray(raw) || !raw.length || raw.length > 8) return;
  const questions: AskQuestion[] = [];
  for (const item of raw) {
    if (!item || typeof item.question !== "string" || !item.question.trim() || item.question.length > 2000
      || questions.some(q => q.question === item.question)) return;
    if (item.options != null && (!Array.isArray(item.options) || item.options.length > 12)) return;
    const { header, choices = [] } = questionDisplay(item);
    if (choices.length !== (item.options?.length ?? 0) || choices.some(c => !c.label)
      || new Set(choices.map(c => c.label)).size !== choices.length) return;
    questions.push({ question: item.question, header, choices, multiSelect: choices.length > 0 && item.multiSelect === true });
  }
  return questions;
}

export function askAnswers(questions: AskQuestion[], data: unknown): Record<string, string | string[]> | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  const answers = new Map<string, string | string[]>();
  for (const [index, q] of questions.entries()) {
    const value = (data as Record<string, unknown>)[`q${index}`];
    const values = q.multiSelect ? value : [value];
    if (!Array.isArray(values) || !values.length || values.length > q.choices.length + 1
      || !values.every(v => typeof v === "string" && v.trim() && v.length <= 8000)) return;
    answers.set(q.question, q.multiSelect ? values : values[0]);
  }
  return Object.fromEntries(answers);
}

type InputDialog = Extract<ExtensionUiRequest, { method: "input" }>;

/**
 * Display-only fields for a native question (Claude Code AskUserQuestion,
 * Codex requestUserInput). Keeps the question text out of the option list so
 * the dialog can lay them out separately; the answer itself stays free text.
 */
export function questionDisplay(raw: { header?: unknown; options?: unknown }): Pick<InputDialog, "header" | "choices"> {
  const header = typeof raw.header === "string" ? raw.header.trim() : "";
  const choices = Array.isArray(raw.options) ? raw.options.flatMap((option: unknown) => {
    if (!option || typeof option !== "object") return [];
    const { label, description } = option as { label?: unknown; description?: unknown };
    const name = typeof label === "string" ? label.trim() : "";
    const detail = typeof description === "string" ? description.trim() : "";
    return name || detail ? [{ label: name, ...(detail ? { description: detail } : {}) }] : [];
  }) : [];
  return { ...(header ? { header } : {}), ...(choices.length ? { choices } : {}) };
}
