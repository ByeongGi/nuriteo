import { NotFoundState } from "#src/app/_components/system-state.tsx";
import { getMessages } from "#src/i18n/server.ts";

export default async function ExamplesNotFound() {
  const t = await getMessages();
  return <NotFoundState homeHref="/examples" homeLabel={t.publicPages.examples.viewExamples} />;
}
