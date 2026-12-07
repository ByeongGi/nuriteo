import type { PublicPublishedExample } from "@nuriteo/api-client";
import Link from "next/link";

import { examplesStyles } from "#src/app/(public)/examples/_components/examples.styles.ts";
import { formatPublishedDate } from "#src/app/(public)/examples/_utils/format-published-date.ts";

export function ExampleCard({ example }: { readonly example: PublicPublishedExample }) {
  const styles = examplesStyles();
  return (
    <Link className={styles.card()} href={`/examples/${example.publicId}`}>
      <h2 className={styles.cardTitle()}>{example.name}</h2>
      <p className={styles.cardMeta()}>버전 {example.versionNumber} · {formatPublishedDate(example.publishedAt)}</p>
    </Link>
  );
}
