"use client";

import type { Workspace } from "@nuriteo/api-client";
import Link from "next/link";

import { useOpenRepositoryForm } from "@/app/(authenticated)/_hooks/use-open-repository-form.ts";
import {
  repositoryName,
  repositoryRoutePath,
  suggestedProjectSlug
} from "@/app/(authenticated)/_utils/repository-route.ts";
import type { RepositoryRoute } from "@/app/(authenticated)/_utils/repository-route.ts";
import { signInHref } from "@/app/(public)/sign-in/_utils/return-to.ts";
import { SystemStateMessage } from "@/app/_components/system-state-message.tsx";
import { Button } from "@/components/ui/button.tsx";
import { SelectField, TextField } from "@/components/ui/field.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { useMessages } from "@/i18n/i18n-provider.tsx";

const HOST_LABELS = { github: "GitHub", gitlab: "GitLab" } as const;

/** Confirms the destination before a repository URL becomes a new Project. */
export function OpenRepositoryForm({
  route,
  workspaces
}: Readonly<{ route: RepositoryRoute; workspaces: readonly Workspace[] }>) {
  const m = useMessages().accountPages.openRepository;
  const { error, open, pending, selectedScope, sessionEnded, setSelectedScope } = useOpenRepositoryForm(
    route,
    workspaces
  );
  const name = repositoryName(route);

  return (
    <Panel title={m.formTitle} description={m.formDescription}>
      <RepositorySummary route={route} />
      {workspaces.length === 0 && (
        <p className="m-0 text-sm text-muted-foreground">
          {m.noWorkspaces}{" "}
          <Link className="font-medium text-link underline underline-offset-4" href="/workspaces">
            {m.viewWorkspaces}
          </Link>
        </p>
      )}
      {workspaces.length > 0 && (
        <form className="grid gap-4" onSubmit={open} aria-busy={pending}>
          <SelectField
            label={m.workspaceLabel}
            disabled={pending}
            options={workspaces.map((workspace) => ({
              value: workspace.storageScopeId,
              label: workspace.displayLabel
            }))}
            required
            value={selectedScope}
            onValueChange={setSelectedScope}
          />
          <TextField label={m.nameLabel} defaultValue={name} disabled={pending} maxLength={200} name="name" required />
          <TextField
            label={m.slugLabel}
            description={m.slugDescription}
            defaultValue={suggestedProjectSlug(name)}
            disabled={pending}
            maxLength={63}
            name="slug"
            pattern="[a-z0-9](?:[a-z0-9\-]{0,61}[a-z0-9])?"
            required
          />
          {error !== undefined && (
            <SystemStateMessage tone="danger">
              <p>{error}</p>
              {sessionEnded && (
                <Link
                  className="w-fit font-medium underline underline-offset-4"
                  href={signInHref(repositoryRoutePath(route))}
                >
                  {m.signInToContinue}
                </Link>
              )}
            </SystemStateMessage>
          )}
          <Button disabled={pending || selectedScope === ""} type="submit" variant="primary">
            {pending ? m.opening : m.open}
          </Button>
        </form>
      )}
    </Panel>
  );
}

function RepositorySummary({ route }: Readonly<{ route: RepositoryRoute }>) {
  const m = useMessages().accountPages.openRepository;
  return (
    <dl className="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
      <dt className="text-muted-foreground">{m.repository}</dt>
      <dd className="m-0 break-all font-medium text-foreground">
        {HOST_LABELS[route.host]} · {route.repository}
      </dd>
      <dt className="text-muted-foreground">{m.branchAndPath}</dt>
      <dd className="m-0 break-all text-foreground">{route.treePath ?? m.defaultBranch}</dd>
    </dl>
  );
}
