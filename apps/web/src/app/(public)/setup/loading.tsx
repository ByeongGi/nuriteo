import { ProductEntryLoading } from "#src/app/_components/product-entry-shell.tsx";
import { getMessages } from "#src/i18n/server.ts";

export default async function SetupLoading() {
  const t = await getMessages();
  return <ProductEntryLoading label={t.publicPages.setup.loading} />;
}
