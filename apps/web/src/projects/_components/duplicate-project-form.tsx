"use client";

import type { Workspace } from "@nuriteo/api-client";
import Link from "next/link";

import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { signInHref } from "@/app/(public)/sign-in/_utils/return-to.ts";
import { SystemStateMessage } from "@/app/_components/system-state-message.tsx";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { SelectField, TextField } from "@/components/ui/field.tsx";
import { useDuplicateProjectForm } from "@/projects/_hooks/use-duplicate-project-form.ts";
import {
  suggestedDuplicateName,
  suggestedDuplicateSlug,
  type DuplicateSource
} from "@/projects/_utils/project-duplicate.ts";

const textClass = "m-0 text-sm leading-relaxed text-muted-foreground [word-break:keep-all]";

export interface DuplicateProjectFormProps {
  readonly initialWorkspaces?: readonly Workspace[] | undefined;
  /** Where to come back after signing in. */
  readonly returnTo: string;
  readonly source: DuplicateSource;
  readonly sourceName: string;
  readonly sourceSlug?: string;
}

export function DuplicateProjectForm({
  initialWorkspaces,
  returnTo,
  source,
  sourceName,
  sourceSlug
}: DuplicateProjectFormProps) {
  const t = useMessages();
  const d = t.projectPanels.duplicate;
  const { duplicate, error, pending, selectedScope, sessionEnded, setSelectedScope, status, workspaces } =
    useDuplicateProjectForm(source, initialWorkspaces);

  if (status === "loading") {
    return (
      <p aria-live="polite" className={textClass}>
        {d.loadingWorkspaces}
      </p>
    );
  }
  if (status === "signed-out") {
    return (
      <div className="grid gap-3">
        <p className={textClass}>{d.signInPrompt}</p>
        <Link
          className={buttonVariants({ className: "w-fit no-underline", variant: "primary" })}
          href={signInHref(returnTo)}
        >
          {d.signInAndDuplicate}
        </Link>
      </div>
    );
  }
  if (status === "unavailable") {
    return <SystemStateMessage tone="danger">{d.workspacesUnavailable}</SystemStateMessage>;
  }
  if (workspaces?.length === 0) {
    return <p className={textClass}>{d.noWorkspaces}</p>;
  }

  return (
    <form aria-busy={pending} className="grid min-w-0 gap-4" onSubmit={duplicate}>
      <SelectField
        disabled={pending}
        label={d.workspace}
        onValueChange={setSelectedScope}
        options={(workspaces ?? []).map((workspace) => ({
          value: workspace.storageScopeId,
          label: workspace.displayLabel
        }))}
        required
        value={selectedScope}
      />
      <TextField
        defaultValue={suggestedDuplicateName(sourceName, t)}
        disabled={pending}
        label={d.name}
        maxLength={200}
        name="name"
        required
      />
      <TextField
        defaultValue={suggestedDuplicateSlug(sourceSlug ?? sourceName)}
        description={d.slugDescription}
        disabled={pending}
        label={d.slug}
        maxLength={63}
        name="slug"
        pattern="[a-z0-9](?:[a-z0-9\\-]{0,61}[a-z0-9])?"
        required
      />
      <p className={textClass}>{d.whatIsCopied}</p>
      {error === undefined ? null : (
        <DuplicateFailure message={error} returnTo={returnTo} sessionEnded={sessionEnded} />
      )}
      <Button className="justify-self-start" disabled={pending || selectedScope === ""} type="submit" variant="primary">
        {pending ? d.duplicating : d.duplicateAndOpen}
      </Button>
    </form>
  );
}

function DuplicateFailure({
  message,
  returnTo,
  sessionEnded
}: Readonly<{ message: string; returnTo: string; sessionEnded: boolean }>) {
  const d = useMessages().projectPanels.duplicate;
  const signIn = sessionEnded ? (
    <Link className="w-fit font-medium underline underline-offset-4" href={signInHref(returnTo)}>
      {d.signInAndContinue}
    </Link>
  ) : null;
  return (
    <SystemStateMessage tone="danger">
      <p>{message}</p>
      {signIn}
    </SystemStateMessage>
  );
}
