import { getSetupStatus } from "@/services/setup/api.ts";

import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { tv } from "tailwind-variants";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { ProductEntryShell } from "#src/app/_components/product-entry-shell.tsx";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).publicPages.setup.metadataTitle };
}

const COMPOSE_BOOTSTRAP_COMMAND = "docker compose run --rm bootstrap-admin";

const setupStyles = tv({
  slots: {
    steps: "m-0 grid list-none gap-5 p-0",
    step: "grid grid-cols-[1.75rem_minmax(0,1fr)] gap-3",
    number: "grid size-7 place-items-center rounded-full bg-selected text-sm font-semibold text-accent-foreground",
    copy: "grid min-w-0 gap-1.5 pt-0.5",
    title: "m-0 text-sm font-semibold",
    description: "m-0 text-sm leading-relaxed text-muted-foreground [word-break:keep-all]",
    command: "block select-all rounded-md bg-subtle p-3 font-mono text-sm [overflow-wrap:anywhere]"
  }
});

export default async function SetupPage() {
  const m = (await getMessages()).publicPages.setup;
  const styles = setupStyles();
  let bootstrapRequired: boolean;

  try {
    const client = await createServerApiClient();
    const result = await getSetupStatus(client);
    bootstrapRequired = result.data.bootstrapRequired;
  } catch (error) {
    return (
      <EntryUnavailable
        description={m.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/setup"
        title={m.unavailableTitle}
      />
    );
  }

  if (!bootstrapRequired) {
    redirect("/sign-in");
  }

  return (
    <ProductEntryShell description={m.description} footer={m.footer} title={m.title} titleId="setup-title">
      <ol className={styles.steps()}>
        <li className={styles.step()}>
          <span aria-hidden="true" className={styles.number()}>
            1
          </span>
          <div className={styles.copy()}>
            <h2 className={styles.title()}>{m.prepareTitle}</h2>
            <p className={styles.description()}>{m.prepareDescription}</p>
          </div>
        </li>
        <li className={styles.step()}>
          <span aria-hidden="true" className={styles.number()}>
            2
          </span>
          <div className={styles.copy()}>
            <h2 className={styles.title()}>{m.runTitle}</h2>
            <p className={styles.description()}>{m.runDescription}</p>
            <code className={styles.command()}>{COMPOSE_BOOTSTRAP_COMMAND}</code>
          </div>
        </li>
        <li className={styles.step()}>
          <span aria-hidden="true" className={styles.number()}>
            3
          </span>
          <div className={styles.copy()}>
            <h2 className={styles.title()}>{m.signInTitle}</h2>
            <p className={styles.description()}>{m.signInDescription}</p>
          </div>
        </li>
      </ol>
      <a className={buttonVariants({ className: "no-underline", size: "lg", variant: "primary" })} href="/">
        {m.checkDone}
      </a>
    </ProductEntryShell>
  );
}
