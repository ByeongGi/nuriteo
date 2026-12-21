import { ProductEntryLoading } from "@/app/_components/product-entry-shell.tsx";
import { getMessages } from "#src/i18n/server.ts";

export default async function ActivationLoading() {
  const t = await getMessages();
  return <ProductEntryLoading label={t.publicPages.activate.loading} />;
}
