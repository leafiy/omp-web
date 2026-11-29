const STORAGE_KEY = "omp-web:history-disk-cache";
const CHANGE_EVENT = "omp-web:history-disk-cache-change";
let fallback = true;

/** Whether this browser keeps conversations on disk. On unless turned off here. */
export function readHistoryDiskEnabled(): boolean {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return stored === null ? fallback : stored !== "false";
  } catch { return fallback; }
}

export function writeHistoryDiskEnabled(enabled: boolean): void {
  fallback = enabled;
  try { localStorage.setItem(STORAGE_KEY, String(enabled)); } catch { /* In-memory fallback. */ }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function subscribeHistoryDiskEnabled(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY || event.key === null) { fallback = true; listener(); }
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(CHANGE_EVENT, listener);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(CHANGE_EVENT, listener);
  };
}
