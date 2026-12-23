"use client";

import type { MfaPolicy, MfaPolicyImpact, MfaPolicyMode, MfaResetTarget } from "@nuriteo/api-client";
import Link from "next/link";

import { IntegrationFacts } from "@/app/(admin)/admin/_components/admin-integration-detail.tsx";
import { AdminNotice, AdminResultNotice } from "@/app/(admin)/admin/_components/admin-notice.tsx";
import { useMfaPolicyEditor } from "@/app/(admin)/admin/_hooks/use-mfa-policy-editor.ts";
import { Badge } from "@/components/ui/badge.tsx";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { TextField } from "@/components/ui/field.tsx";
import { NumberField } from "@/components/ui/number-field.tsx";
import { PageHeader } from "@/components/ui/page-header.tsx";
import { Page, PageForm } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { RadioCardGroup } from "@/components/ui/radio-group.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { formatMessage } from "#src/i18n/format.ts";

const POLICY_MODES: readonly MfaPolicyMode[] = ["off", "administrators", "all_local_users"];

type MfaScreen = ReturnType<typeof useMfaPolicyEditor>;

export function MfaPolicyEditor({
  initial,
  view = "policy"
}: {
  readonly initial: MfaPolicy;
  readonly view?: "policy" | "reset";
}) {
  const screen = useMfaPolicyEditor(initial);
  return (
    <Page>
      {view === "policy" ? <PolicyView {...screen} /> : null}
      {view === "reset" ? <ResetView {...screen} /> : null}
    </Page>
  );
}

function PolicyView({
  changeGraceDays,
  changeMode,
  feedback,
  graceDays,
  impact,
  mode,
  mutation,
  policy,
  preview,
  previewIsCurrent,
  refresh,
  save
}: MfaScreen) {
  const copy = useMessages().admin.mfaPolicy;
  const busy = mutation.isPending;
  return (
    <>
      <PageHeader title={copy.title} description={copy.description} />
      <PageForm>
        <Panel>
          <form className="grid gap-6" onSubmit={save} aria-busy={busy}>
            <RadioCardGroup
              label={copy.required}
              name="mode"
              options={POLICY_MODES.map((value) => ({
                value,
                description: copy.modes[value].description,
                label: <PolicyOptionLabel current={value === policy.mode} label={copy.modes[value].label} />
              }))}
              value={mode}
              disabled={busy}
              onValueChange={changeMode}
            />
            {mode === "off" ? null : (
              <NumberField
                className="max-w-56"
                label={copy.grace}
                min={0}
                max={30}
                step={1}
                value={graceDays}
                disabled={busy}
                description={copy.graceDescription}
                onValueChange={changeGraceDays}
              />
            )}
            {previewIsCurrent && impact !== undefined ? (
              <PolicyImpact busy={busy} impact={impact} />
            ) : (
              <PolicyPreview busy={busy} onPreview={preview} />
            )}
          </form>
        </Panel>
        <AdminResultNotice
          result={feedback}
          action={feedback?.reconcile ? <Button onClick={refresh}>{copy.reload}</Button> : undefined}
        />
      </PageForm>
    </>
  );
}

function PolicyPreview({ busy, onPreview }: { readonly busy: boolean; readonly onPreview: () => void }) {
  const copy = useMessages().admin.mfaPolicy;
  return (
    <div className="grid gap-3">
      <p className="m-0 text-sm text-muted-foreground">{copy.previewNote}</p>
      <Button className="justify-self-start max-[40rem]:w-full" variant="primary" onClick={onPreview} disabled={busy}>
        {busy ? copy.reviewing : copy.review}
      </Button>
    </div>
  );
}

function PolicyOptionLabel({ current, label }: { readonly current: boolean; readonly label: string }) {
  const copy = useMessages().admin.mfaPolicy;
  if (!current) return label;
  return (
    <span className="flex flex-wrap items-center gap-2">
      {label}
      <Badge size="sm" variant="status">
        {copy.current}
      </Badge>
    </span>
  );
}

function PolicyImpact({ busy, impact }: { readonly busy: boolean; readonly impact: MfaPolicyImpact }) {
  const copy = useMessages().admin.mfaPolicy;
  // The server rejects a required policy until one local administrator can pass it.
  const blocked = impact.mode !== "off" && impact.enrolledLocalAdministrators === 0;
  return (
    <section
      aria-labelledby="mfa-impact-title"
      className="grid gap-4 border-t border-border pt-6 outline-none"
      ref={focusOnMount}
      tabIndex={-1}
    >
      <h2 className="m-0 text-base font-semibold" id="mfa-impact-title">
        {copy.impactTitle}
      </h2>
      {impact.mode === "off" ? (
        <p className="m-0 text-sm text-muted-foreground">{copy.offImpact}</p>
      ) : (
        <IntegrationFacts
          items={[
            { label: copy.affected, value: formatMessage(copy.people, { count: impact.affectedUsers }) },
            { label: copy.unenrolled, value: formatMessage(copy.people, { count: impact.unenrolledUsers }) },
            { label: copy.restricted, value: formatMessage(copy.people, { count: impact.immediatelyRestrictedUsers }) },
            {
              label: copy.enrolledAdmins,
              value: formatMessage(copy.people, { count: impact.enrolledLocalAdministrators })
            }
          ]}
        />
      )}
      {blocked ? (
        <AdminNotice
          tone="warning"
          action={
            <Link className={buttonVariants({ variant: "primary" })} href="/account/security">
              {copy.enrollSelf}
            </Link>
          }
        >
          {copy.blocked}
        </AdminNotice>
      ) : null}
      {impact.immediatelyRestrictedUsers > 0 && !blocked ? (
        <AdminNotice tone="warning">
          {formatMessage(copy.immediate, { count: impact.immediatelyRestrictedUsers })}
        </AdminNotice>
      ) : null}
      {blocked ? null : <ApplyPolicy busy={busy} />}
    </section>
  );
}

function ApplyPolicy({ busy }: { readonly busy: boolean }) {
  const copy = useMessages().admin.mfaPolicy;
  return (
    <Button className="justify-self-start max-[40rem]:w-full" type="submit" variant="primary" disabled={busy}>
      {busy ? copy.applying : copy.apply}
    </Button>
  );
}

function focusOnMount(node: HTMLElement | null) {
  node?.focus();
}

function ResetView({
  closeReset,
  feedback,
  mutation,
  reset,
  search,
  selectTarget,
  selectedTarget,
  targets
}: MfaScreen) {
  const copy = useMessages().admin.mfaPolicy;
  const busy = mutation.isPending;
  return (
    <>
      <PageHeader title={copy.resetTitle} description={copy.resetDescription} />
      <PageForm>
        <Panel>
          <form
            className="flex items-start gap-3 max-[40rem]:grid min-[40.0625rem]:[&>[data-slot=button]]:mt-[1.5625rem]"
            onSubmit={search}
            role="search"
            aria-busy={busy}
          >
            <TextField
              className="flex-1"
              label={copy.search}
              name="query"
              required
              minLength={2}
              maxLength={200}
              autoComplete="off"
            />
            <Button type="submit" variant="primary" disabled={busy}>
              {copy.searchButton}
            </Button>
          </form>
          <p className="m-0 text-sm text-muted-foreground">{copy.verifyIdentity}</p>
        </Panel>
        <AdminResultNotice result={feedback} />
        {targets === undefined ? null : (
          <Panel flush>
            <ResetTargets busy={busy} targets={targets} onSelect={selectTarget} />
          </Panel>
        )}
      </PageForm>
      <ConfirmationDialog
        busy={busy}
        open={selectedTarget !== undefined}
        title={copy.confirmTitle}
        description={formatMessage(copy.confirmDescription, {
          email: selectedTarget?.email ?? "",
          name: selectedTarget?.displayName ?? ""
        })}
        confirmLabel={busy ? copy.resetting : copy.resetConfirm}
        onCancel={closeReset}
        onConfirm={() => void reset()}
      />
    </>
  );
}

function ResetTargets({
  busy,
  onSelect,
  targets
}: {
  readonly busy: boolean;
  readonly onSelect: (target: MfaResetTarget) => void;
  readonly targets: readonly MfaResetTarget[];
}) {
  const copy = useMessages().admin.mfaPolicy;
  if (targets.length === 0) {
    return <EmptyState title={copy.noTargets}>{copy.noTargetsBody}</EmptyState>;
  }
  return (
    <ul aria-label={copy.results} className="m-0 list-none divide-y divide-border p-0">
      {targets.map((target) => (
        <li
          className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 max-[48rem]:px-4"
          key={target.credentialGeneration}
        >
          <span className="grid min-w-0 gap-0.5 text-sm [overflow-wrap:anywhere]">
            <strong className="font-semibold">{target.displayName}</strong>
            <span className="text-muted-foreground">{target.email}</span>
          </span>
          <Button
            aria-label={formatMessage(copy.resetLabel, { name: target.displayName })}
            disabled={busy}
            onClick={() => onSelect(target)}
          >
            {copy.reset}
          </Button>
        </li>
      ))}
    </ul>
  );
}
