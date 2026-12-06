/**
 * The Clipboard API exists only in secure contexts; a plain-HTTP LAN page uses
 * the legacy copy command. Rejects when neither copied, so callers never claim
 * success for text that is not on the clipboard.
 */
export function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).catch(() => legacyCopy(text));
  }
  return legacyCopy(text);
}

function legacyCopy(text: string): Promise<void> {
  const ta = document.createElement("textarea");
  try {
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    return document.execCommand("copy") ? Promise.resolve() : Promise.reject(new Error("Copy was refused"));
  } catch (error) {
    return Promise.reject(error);
  } finally {
    ta.remove();
  }
}
