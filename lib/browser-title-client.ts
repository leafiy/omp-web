const selector = 'meta[name="omp-web-custom-title"]';

export function customBrowserTitle() {
  return document.querySelector<HTMLMetaElement>(selector)?.content || "";
}

export function applyBrowserTitle(title: string) {
  let meta = document.querySelector<HTMLMetaElement>(selector);
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "omp-web-custom-title";
    document.head.append(meta);
  }
  meta.content = title;
  document.title = title || "OMP Web";
}
