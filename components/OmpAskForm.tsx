"use client";

import { createElement, useId, useMemo, type ReactNode } from "react";
import { ompFormAnswer } from "@/lib/omp-form-answer";
import { useI18n } from "@/hooks/useI18n";
import type { FormAnswer } from "@/lib/types";

// Parse in inert template contents. Never mount native HTML or copy attributes
// wholesale: form actions, custom elements, URLs and handlers are untrusted.
function formContents(html: string, prefix: string) {
  if (typeof html !== "string" || html.length > 128_000 || typeof document === "undefined") return null;
  const template = document.createElement("template");
  template.innerHTML = html;
  const form = template.content.firstElementChild;
  if (form?.localName !== "form" || template.content.childElementCount !== 1) return null;
  const names = new Map<string, string>();
  const groups = new Set<string>();
  const requiredChecks = new Set<string>();
  const scopedId = (id: string | null) => id ? `${prefix}-${id}` : undefined;
  const render = (node: Node, key: number, depth: number): ReactNode => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent;
    if (node.nodeType !== Node.ELEMENT_NODE) return null;
    if (depth > 32) throw new Error("nesting");
    const el = node as Element, tag = el.localName;
    if (tag === "input" || tag === "textarea") {
      const name = el.getAttribute("name"), type = tag === "textarea" ? tag : el.getAttribute("type")?.toLowerCase() || "text";
      const choice = type === "radio" || type === "checkbox";
      if (!name || !(choice || type === "text" || tag === "textarea")) throw new Error("control");
      if (names.has(name)) {
        if (!choice || names.get(name) !== type) throw new Error("mixed controls");
        if (type === "checkbox") groups.add(name);
      }
      names.set(name, type);
      const required = el.hasAttribute("required");
      if (type === "checkbox" && required) requiredChecks.add(name);
      const props = { name, id: scopedId(el.getAttribute("id")), disabled: el.hasAttribute("disabled"), required: type !== "checkbox" && required, placeholder: el.getAttribute("placeholder") ?? undefined };
      if (tag === "textarea") return <textarea {...props} key={key} defaultValue={el.textContent || ""} />;
      return <input {...props} key={key} type={type} defaultValue={el.getAttribute("value") ?? (choice ? "on" : "")} defaultChecked={choice && el.hasAttribute("checked")}
        style={choice ? { width: 18, height: 18, verticalAlign: "middle", marginRight: 6, accentColor: "var(--accent)" } : undefined} />;
    }
    if (tag === "br") return <br key={key} />;
    if (!["p", "fieldset", "legend", "label", "div", "span", "strong", "em", "b", "i", "code", "ul", "ol", "li", "small", "table", "caption", "thead", "tbody", "tfoot", "tr", "th", "td"].includes(tag)) throw new Error("element");
    const children = Array.from(el.childNodes, (n, i) => render(n, i, depth + 1));
    if (tag === "label") return <label key={key} htmlFor={scopedId(el.getAttribute("for"))} style={{ display: "block", padding: "8px 0", cursor: "pointer" }}>{children}</label>;
    if (tag === "fieldset") return <fieldset key={key} disabled={el.hasAttribute("disabled")} style={{ minWidth: 0, marginTop: 12 }}>{children}</fieldset>;
    if (tag === "table") return <div key={key} style={{ overflowX: "auto" }}><table style={{ width: "100%" }}>{children}</table></div>;
    if (tag === "th" || tag === "td") return createElement(tag, { key, style: { padding: 6, textAlign: "left", borderBottom: "1px solid var(--border)" } }, children);
    return createElement(tag, { key }, children);
  };
  try {
    const children = Array.from(form.childNodes, (n, i) => render(n, i, 0));
    return names.size ? { children, groups, requiredChecks } : null;
  } catch { return null; }
}

export function OmpAskForm({ html, title, onSubmit, onCancel }: { html: string; title: string; onSubmit: (data: FormAnswer) => void; onCancel: () => void }) {
  const { t } = useI18n();
  const prefix = useId();
  const contents = useMemo(() => formContents(html, prefix), [html, prefix]);
  return <div style={{ position: "absolute", inset: 0, zIndex: 90, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gridTemplateRows: "minmax(0, 1fr)", placeItems: "center", padding: 16, background: "rgba(0,0,0,.18)" }}>
    <form role="dialog" aria-modal="true" aria-label={title} style={{ width: "min(560px, 100%)", maxHeight: "90%", overflow: "auto", padding: 16, border: "1px solid var(--border)", borderRadius: 8, background: "var(--bg-panel)", color: "var(--text)" }} onSubmit={event => {
      event.preventDefault();
      if (!contents) return;
      const form = event.currentTarget;
      const data = new FormData(form);
      // OMP requires at least one checked option, not every marked box.
      for (const name of contents.requiredChecks) {
        if (data.has(name)) continue;
        const first = Array.from(form.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:enabled')).find(input => input.name === name);
        if (!first) continue;
        first.setCustomValidity(t("chat.askSelectOne"));
        first.reportValidity();
        first.setCustomValidity("");
        return;
      }
      onSubmit(ompFormAnswer(data, contents.groups));
    }}>
      <strong>{title}</strong>
      <div style={{ overflowWrap: "anywhere" }}>{contents?.children ?? t("chat.unsupportedAskForm")}</div>
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 12, marginTop: 12 }}>
        <button type="button" onClick={onCancel} style={{ padding: "8px 14px", cursor: "pointer" }}>{t("chat.cancel")}</button>
        {contents && <button type="submit" style={{ padding: "8px 16px", borderRadius: 6, border: "1px solid var(--accent)", color: "var(--accent)", cursor: "pointer" }}>{t("chat.submit")}</button>}
      </div>
    </form>
  </div>;
}
