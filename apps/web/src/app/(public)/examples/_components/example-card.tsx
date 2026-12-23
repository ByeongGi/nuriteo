"use client";

import type { PublicPublishedExample } from "@nuriteo/api-client";
import Link from "next/link";

import { examplesStyles } from "#src/app/(public)/examples/_components/examples.styles.ts";
import { formatPublishedDate } from "#src/app/(public)/examples/_utils/format-published-date.ts";
import { formatMessage } from "#src/i18n/format.ts";
import { useLocale, useMessages } from "#src/i18n/i18n-provider.tsx";

export function ExampleCard({ example }: { readonly example: PublicPublishedExample }) {
  const t = useMessages();
  const locale = useLocale();
  const styles = examplesStyles();
  return (
    <Link className={styles.card()} href={`/examples/${example.publicId}`}>
      <h2 className={styles.cardTitle()}>{example.name}</h2>
      <p className={styles.cardMeta()}>
        {formatMessage(t.publicPages.examples.cardMeta, {
          date: formatPublishedDate(example.publishedAt, locale),
          version: example.versionNumber
        })}
      </p>
    </Link>
  );
}
