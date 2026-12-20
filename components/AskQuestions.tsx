"use client";

import { useId, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { AskQuestion, FormAnswer } from "@/lib/types";
import styles from "./OmpAskForm.module.css";

/** Structured Pi / Claude questions. All labels and descriptions are plain text. */
export function AskQuestions({ questions, onSubmit, onCancel }: {
  questions: AskQuestion[];
  onSubmit: (answers: FormAnswer) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const prefix = useId();
  // Store indices rather than labels: a choice may itself be named “Other”.
  const [rows, setRows] = useState(() => questions.map(() => ({ selected: [] as number[], text: "" })));
  const answers = questions.map((q, i) => {
    const { selected, text } = rows[i];
    if (!q.choices.length) return [text.trim()];
    return selected.map(index => q.choices[index]?.label ?? text.trim());
  });
  const complete = answers.every(row => row.length > 0 && row.every(Boolean));
  return <div style={{ position: "absolute", inset: 0, zIndex: 90, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gridTemplateRows: "minmax(0, 1fr)", placeItems: "center", padding: 16, background: "rgba(0,0,0,.18)" }}>
    <form role="dialog" aria-modal="true" aria-labelledby={prefix} className={styles.dialog} onSubmit={event => {
      event.preventDefault();
      if (complete) onSubmit(Object.fromEntries(answers.map((row, i) => [`q${i}`, questions[i].multiSelect ? row : row[0]])));
    }}>
      <strong id={prefix}>{t("chat.askTitle")}</strong>
      <div className={styles.questions}>
        {questions.map((q, i) => {
          const row = rows[i];
          const update = (patch: Partial<typeof row>) => setRows(old => old.map((value, index) => index === i ? { ...value, ...patch } : value));
          const options = q.choices.length ? [...q.choices, { label: t("chat.askOther"), description: undefined }] : [];
          const custom = !options.length || row.selected.includes(q.choices.length);
          return <fieldset key={i}>
            <legend>
              {q.header && <small style={{ display: "block", color: "var(--accent)" }}>{q.header}</small>}
              {questions.length > 1 && `${i + 1}. `}{q.question}
              {q.multiSelect && <small style={{ color: "var(--text-muted)" }}> · {t("chat.askMultiple")}</small>}
            </legend>
            {options.map(({ label, description }, index) => {
              const checked = row.selected.includes(index);
              return <label key={index} style={{ color: checked ? "var(--accent)" : "var(--text)" }}>
                <input type={q.multiSelect ? "checkbox" : "radio"} name={`${prefix}-${i}`} checked={checked}
                  style={{ width: 18, height: 18, verticalAlign: "middle", marginRight: 8, accentColor: "var(--accent)" }}
                  onChange={() => update({ selected: !q.multiSelect ? [index] : checked ? row.selected.filter(n => n !== index) : [...row.selected, index] })} />
                {label}
                {description && <small style={{ display: "block", marginLeft: 26, color: "var(--text-muted)", whiteSpace: "pre-wrap" }}>{description}</small>}
              </label>;
            })}
            {custom && <textarea aria-label={q.question} placeholder={t("chat.askText")} required maxLength={8000} value={row.text} onChange={event => update({ text: event.target.value })} />}
          </fieldset>;
        })}
      </div>
      <div className={styles.actions}>
        <button type="button" onClick={onCancel} style={{ padding: "8px 14px", cursor: "pointer" }}>{t("chat.cancel")}</button>
        <button type="submit" disabled={!complete} style={{ padding: "8px 16px", borderRadius: 6, border: "1px solid var(--accent)", color: "var(--accent)", opacity: complete ? 1 : 0.45, cursor: complete ? "pointer" : "not-allowed" }}>{t("chat.submit")}</button>
      </div>
    </form>
  </div>;
}
