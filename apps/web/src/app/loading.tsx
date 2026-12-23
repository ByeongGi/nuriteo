import { LoadingShell } from "#src/components/ui/loading-shell.tsx";
import { getMessages } from "#src/i18n/server.ts";

export default async function Loading() {
  const t = await getMessages();
  return (
    <main
      id="main-content"
      className="mx-auto w-full max-w-[72rem] px-8 py-8 max-[48rem]:px-4 max-[48rem]:py-5"
      aria-busy="true"
      aria-live="polite"
    >
      <LoadingShell label={t.common.loadingScreen} showBodyLine />
    </main>
  );
}
