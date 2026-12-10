"use client";

import { createElement, useMemo, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { FormAnswer } from "@/lib/types";

// Parse in inert template contents. Never mount native HTML or copy attributes
// wholesale: form actions, custom elements, URLs and handlers are untrusted.
function formContents(html: string): ReactNode[] | null {
  if (typeof html !== "string" || html.length > 128_000 || typeof document === "undefined") return null;
  const template = document.createElement("template");
  template.innerHTML = html;
  const form = template.content.firstElementChild;
  if (form?.localName !== "form" || template.content.childElementCount !== 1) return null;
  const names = new Map<string, string>();
  const render = (node: Node, key: number, depth: number): ReactNode => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent;
    if (node.nodeType !== Node.ELEMENT_NODE) return null;
    if (depth > 32) throw new Error("nesting");
    const el = node as Element, tag = el.localName;
    if (tag === "input" || tag === "textarea") {
      const name = el.getAttribute("name"), type = tag === "textarea" ? tag : el.getAttribute("type")?.toLowerCase() || "text";
      if (!name || !["radio", "text", "textarea"].includes(type) || names.has(name) && !(type === "radio" && names.get(name) === type)) throw new Error("control");
      names.set(name, type);
      const props = { name, required: el.hasAttribute("required"), placeholder: el.getAttribute("placeholder") ?? undefined };
      if (tag === "textarea") return <textarea {...props} key={key} defaultValue={el.textContent || ""} />;
      return <input {...props} key={key} type={type} defaultValue={el.getAttribute("value") ?? (type === "radio" ? "on" : "")} defaultChecked={type === "radio" && el.hasAttribute("checked")} />;
    }
    if (tag === "br") return <br key={key} />;
    if (!["p", "fieldset", "legend", "label", "div", "span", "strong", "em", "b", "i", "code", "ul", "ol", "li"].includes(tag)) throw new Error("element");
    return createElement(tag, { key, ...(tag === "label" ? { style: { display: "block", padding: "6px 0" } } : {}) }, Array.from(el.childNodes, (n, i) => render(n, i, depth + 1)));
  };
  try {
    const children = Array.from(form.childNodes, (n, i) => render(n, i, 0));
    return names.size ? children : null;
  } catch { return null; }
}

export function OmpAskForm({ html, title, onSubmit, onCancel }: { html: string; title: string; onSubmit: (data: FormAnswer) => void; onCancel: () => void }) {
  const { t } = useI18n();
  const contents = useMemo(() => formContents(html), [html]);
  return <div style={{ position: "absolute", inset: 0, zIndex: 90, display: "grid", placeItems: "center", padding: 16, background: "rgba(0,0,0,.18)" }}>
    <form role="dialog" aria-modal="true" aria-label={title} style={{ width: "min(560px, 100%)", maxHeight: "90%", overflow: "auto", padding: 16, border: "1px solid var(--border)", borderRadius: 8, background: "var(--bg-panel)", color: "var(--text)" }} onSubmit={event => {
      event.preventDefault();
      if (contents) onSubmit(Object.fromEntries(Array.from(new FormData(event.currentTarget), ([key, value]) => [key, String(value)])));
    }}>
      <strong>{title}</strong>
      <div>{contents ?? t("chat.unsupportedAskForm")}</div>
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 12, marginTop: 12 }}>
        <button type="button" onClick={onCancel}>{t("chat.cancel")}</button>
        {contents && <button type="submit">{t("chat.submit")}</button>}
      </div>
    </form>
  </div>;
}
