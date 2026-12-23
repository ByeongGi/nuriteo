"use client";

import type { PublicPublishedExample, Workspace } from "@nuriteo/api-client";
import Link from "next/link";

import { useForkExampleForm } from "@/app/(public)/examples/_hooks/use-fork-example-form.ts";
import { examplesStyles } from "@/app/(public)/examples/_components/examples.styles.ts";
import { signInHref } from "@/app/(public)/sign-in/_utils/return-to.ts";
import { SystemStateMessage } from "@/app/_components/system-state-message.tsx";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { SelectField, TextField } from "@/components/ui/field.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

export interface ForkExampleFormProps {
  readonly example: PublicPublishedExample;
  readonly initialWorkspaces?: readonly Workspace[] | undefined;
}

export function ForkExampleForm({ example, initialWorkspaces }: ForkExampleFormProps) {
  const e = useMessages().publicPages.examples;
  const styles = examplesStyles();
  const { error, fork, forkSessionEnded, pending, selectedScope, setSelectedScope, status, workspaces } =
    useForkExampleForm(example, initialWorkspaces);
  const returnTo = `/examples/${example.publicId}/versions/${example.versionNumber}`;

  if (status === "loading") {
    return (
      <p aria-live="polite" className={styles.text()}>
        {e.checkingWorkspaces}
      </p>
    );
  }
  if (status === "signed-out") {
    return (
      <>
        <p className={styles.text()}>{e.signInToFork}</p>
        <Link className={buttonVariants({ className: "no-underline", variant: "primary" })} href={signInHref(returnTo)}>
          {e.signInAndFork}
        </Link>
      </>
    );
  }
  if (status === "unavailable") {
    return <SystemStateMessage tone="danger">{e.workspacesUnavailable}</SystemStateMessage>;
  }
  if (workspaces?.length === 0) {
    return (
      <p className={styles.text()}>
        {e.noWorkspaces}{" "}
        <Link className="font-medium text-link underline underline-offset-4" href="/workspaces">
          {e.viewWorkspaces}
        </Link>
      </p>
    );
  }

  return (
    <form className={styles.form()} onSubmit={fork} aria-busy={pending}>
      <SelectField
        label={e.workspace}
        disabled={pending}
        options={(workspaces ?? []).map((workspace) => ({
          value: workspace.storageScopeId,
          label: workspace.displayLabel
        }))}
        required
        value={selectedScope}
        onValueChange={setSelectedScope}
      />
      <TextField
        label={e.projectName}
        defaultValue={formatMessage(e.copyName, { name: example.name })}
        disabled={pending}
        maxLength={200}
        name="name"
        required
      />
      <TextField
        label={e.projectSlug}
        description={e.projectSlugDescription}
        defaultValue={suggestedSlug(example.name)}
        disabled={pending}
        maxLength={63}
        name="slug"
        pattern="[a-z0-9](?:[a-z0-9\\-]{0,61}[a-z0-9])?"
        required
      />
      {error === undefined ? null : (
        <SystemStateMessage tone="danger">
          <p>{error}</p>
          {forkSessionEnded && (
            <Link className="w-fit font-medium underline underline-offset-4" href={signInHref(returnTo)}>
              {e.signInAndContinue}
            </Link>
          )}
        </SystemStateMessage>
      )}
      <Button disabled={pending || selectedScope === ""} type="submit" variant="primary">
        {pending ? e.forking : e.fork}
      </Button>
    </form>
  );
}

function suggestedSlug(name: string): string {
  const normalized = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 58)
    .replace(/-+$/gu, "");
  return normalized === "" ? "example-fork" : `${normalized}-fork`;
}
