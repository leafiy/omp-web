import { Suspense } from "react";
import { AppShell } from "@/components/AppShell";
import { WebAuthGuard } from "@/components/WebAuthGuard";
import { I18nProvider } from "@/hooks/useI18n";

import { readBrowserTitle } from "@/lib/browser-title-config";

export const dynamic = "force-dynamic";

export async function generateMetadata() {
  const title = await readBrowserTitle();
  return { title: title || "OMP Web", other: { "omp-web-custom-title": title } };
}

export default function Home() {
  return (
    <Suspense>
      <I18nProvider>
        <WebAuthGuard />
        <AppShell />
      </I18nProvider>
    </Suspense>
  );
}
