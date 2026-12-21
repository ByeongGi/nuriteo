import type { Metadata } from "next";
import { Suspense } from "react";

import { ActivationForm } from "@/app/(public)/activate/_components/activation-form.tsx";
import { ProductEntryLoading } from "@/app/_components/product-entry-shell.tsx";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).publicPages.activate.metadataTitle };
}

export default async function ActivatePage() {
  const t = await getMessages();
  return (
    <Suspense fallback={<ProductEntryLoading label={t.publicPages.activate.loading} />}>
      <ActivationForm />
    </Suspense>
  );
}
