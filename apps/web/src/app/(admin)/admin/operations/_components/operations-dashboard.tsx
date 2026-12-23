"use client";

import type {
  AdminCleanupQueue,
  AdminDependencyCategory,
  AdminOperations,
  AdminOperationsState,
  AdminUsage
} from "@nuriteo/api-client";
import Link from "next/link";
import type { ReactNode } from "react";

import { Facts, Row, Rows, StatusSummary } from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { SupportBundleDownload } from "#src/app/(admin)/admin/operations/_components/support-bundle-download.tsx";
import {
  formatAge,
  formatBytes,
  formatCount,
  formatDateTime
} from "#src/app/(admin)/admin/operations/_utils/format.ts";
import { Badge } from "#src/components/ui/badge.tsx";
import { Button } from "#src/components/ui/button.tsx";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";

const STATE_TONES = {
  nominal: "success",
  degraded: "warning",
  unavailable: "danger"
} as const satisfies Record<AdminOperationsState, string>;

interface Issue {
  readonly action?: ReactNode;
  readonly description: string;
  readonly state: AdminOperationsState;
  readonly title: string;
}

export function OperationsDashboard({ operations }: { readonly operations: AdminOperations }) {
  const t = useMessages();
  const copy = t.admin.operations;
  const issues = findIssues(operations, t);
  const nominal = operations.overallState === "nominal";
  return (
    <Page>
      <PageHeader title={copy.title} description={copy.description} />

      <StatusSummary
        badge={copy.states[operations.overallState]}
        tone={STATE_TONES[operations.overallState]}
        title={nominal ? copy.nominalTitle : copy.attentionTitle}
        description={
          <>
            {nominal ? copy.nominalDescription : copy.attentionDescription}{" "}
            <time dateTime={operations.generatedAt}>
              {formatMessage(copy.asOf, { time: formatDateTime(operations.generatedAt, t) })}
            </time>
          </>
        }
      />

      {issues.length > 0 ? (
        <Panel flush title={copy.issuesTitle} description={copy.issuesDescription}>
          <Rows>
            {issues.map((issue) => (
              <Row
                key={issue.title}
                title={
                  <>
                    <StateBadge state={issue.state} />
                    <span>{issue.title}</span>
                  </>
                }
                description={issue.description}
              >
                {issue.action}
              </Row>
            ))}
          </Rows>
        </Panel>
      ) : null}

      <Panel
        flush
        title={copy.checksTitle}
        footer={
          <>
            <span>{copy.checksFooter}</span>
            <span className="flex flex-wrap gap-2">
              <Button render={<Link href="/admin/operations/backups" />}>{copy.checkBackups}</Button>
              <Button render={<Link href="/admin/operations/email-deliveries" />}>{copy.checkEmail}</Button>
            </span>
          </>
        }
      >
        <Rows>
          <Row title={copy.dependenciesTitle} description={copy.dependenciesDescription}>
            <StateBadge state={operations.dependencies.state} />
          </Row>
          <Row title={copy.cleanupTitle} description={cleanupDescription(operations.cleanup, t)}>
            <Button render={<Link href="/admin/operations/storage-cleanup" />}>{copy.viewCleanup}</Button>
            <StateBadge state={operations.cleanup.state} />
          </Row>
        </Rows>
      </Panel>

      <Panel title={copy.usageTitle}>
        <Usage usage={operations.usage} />
      </Panel>

      <SupportBundleDownload preview={operations.supportBundle} />
    </Page>
  );
}

function StateBadge({ state }: { readonly state: AdminOperationsState }) {
  const t = useMessages();
  return (
    <Badge size="sm" tone={STATE_TONES[state]} variant="status">
      {t.admin.operations.states[state]}
    </Badge>
  );
}

function Usage({ usage }: { readonly usage: AdminUsage }) {
  const t = useMessages();
  const usageCopy = t.admin.operations.usage;
  if (usage.state === "unavailable")
    return <p className="m-0 text-sm text-muted-foreground">{usageCopy.unavailable}</p>;
  return (
    <>
      <Facts
        items={[
          { label: usageCopy.users, value: count(usage.activeUsers, usageCopy.peopleCount, t) },
          { label: usageCopy.organizations, value: count(usage.activeOrganizations, usageCopy.itemCount, t) },
          { label: usageCopy.projects, value: count(usage.activeProjects, usageCopy.itemCount, t) },
          { label: usageCopy.bundles, value: count(usage.verifiedBundles, usageCopy.itemCount, t) },
          { label: usageCopy.storage, value: bytes(usage.trackedPhysicalBytes, t) },
          { label: usageCopy.reserved, value: bytes(usage.reservedBytes, t) }
        ]}
      />
      <p className="m-0 text-sm text-muted-foreground">{usageCopy.note}</p>
    </>
  );
}

function findIssues({ cleanup, dependencies, usage }: AdminOperations, t: Messages): readonly Issue[] {
  const issuesCopy = t.admin.operations.issues;
  const issues: Issue[] = [];
  if (dependencies.state !== "nominal") {
    issues.push({ state: dependencies.state, ...dependencyIssue(dependencies.category, t) });
  }
  if (cleanup.state !== "nominal") {
    issues.push({
      state: cleanup.state,
      title: cleanup.state === "unavailable" ? issuesCopy.cleanupUnavailableTitle : issuesCopy.cleanupBackloggedTitle,
      description:
        cleanup.state === "unavailable"
          ? issuesCopy.cleanupUnavailableDescription
          : formatMessage(issuesCopy.cleanupBackloggedDescription, { summary: cleanupDescription(cleanup, t) })
    });
  }
  if (usage.state !== "nominal") {
    issues.push({ state: usage.state, title: issuesCopy.usageTitle, description: issuesCopy.usageDescription });
  }
  return issues;
}

function cleanupDescription(cleanup: AdminCleanupQueue, t: Messages): string {
  const cleanupCopy = t.admin.operations.cleanup;
  if (cleanup.state === "unavailable") return cleanupCopy.unavailable;
  const counts = [
    [cleanupCopy.failed, cleanup.failedCount],
    [cleanupCopy.retrying, cleanup.retryCount],
    [cleanupCopy.running, cleanup.runningCount],
    [cleanupCopy.queued, cleanup.queueDepth]
  ] as const;
  const active = counts
    .filter(([, value]) => value !== null && value > 0)
    .map(([label, value]) => formatMessage(cleanupCopy.count, { count: formatCount(value ?? 0, t), label }));
  if (active.length === 0) return cleanupCopy.empty;
  const age = cleanup.oldestEligibleAgeSeconds;
  return `${active.join(", ")}.${age === null ? "" : formatMessage(cleanupCopy.oldest, { age: formatAge(age, t) })}`;
}

function dependencyIssue(
  category: AdminDependencyCategory | null,
  t: Messages
): { readonly description: string; readonly title: string } {
  const dependenciesCopy = t.admin.operations.dependencies;
  if (category === null) return dependenciesCopy.unknown;
  return dependenciesCopy[category];
}

function count(value: number | null, template: string, t: Messages): string {
  return value === null ? t.admin.common.unavailable : formatMessage(template, { count: formatCount(value, t) });
}

function bytes(value: string | null, t: Messages): string {
  return value === null ? t.admin.common.unavailable : formatBytes(value, t);
}
