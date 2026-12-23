"use client";

import type { OidcProvider } from "@nuriteo/api-client";
import Link from "next/link";

import {
  formatIntegrationDate,
  IntegrationFacts,
  IntegrationList,
  IntegrationListItem,
  IntegrationStatus,
  IntegrationTechnicalDetails
} from "@/app/(admin)/admin/_components/admin-integration-detail.tsx";
import { AdminAreaNotice, AdminNotice } from "@/app/(admin)/admin/_components/admin-notice.tsx";
import { CopyableValue } from "@/app/(admin)/admin/_components/copyable-value.tsx";
import { IntegrationCaDisclosure } from "@/app/(admin)/admin/_components/integration-ca-console.tsx";
import { SavedTextField } from "@/app/(admin)/admin/_components/saved-text-field.tsx";
import {
  useNewOidcProvider,
  useOidcProvider
} from "@/app/(admin)/admin/authentication/oidc/_hooks/use-oidc-provider-console.ts";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { TextField } from "@/components/ui/field.tsx";
import { PageHeader } from "@/components/ui/page-header.tsx";
import { Page, PageForm } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { formatMessage } from "#src/i18n/format.ts";

const listHref = "/admin/authentication/oidc";

export function OidcProviderList({ providers }: { readonly providers: readonly OidcProvider[] }) {
  const copy = useMessages().admin.oidcProviders.console;
  const createLink = (
    <Link className={buttonVariants({ variant: "primary" })} href={`${listHref}/new`}>
      {copy.add}
    </Link>
  );
  return (
    <Page>
      <PageHeader
        title={copy.title}
        description={copy.description}
        actions={providers.length === 0 ? undefined : createLink}
      />
      <Panel flush>
        {providers.length === 0 ? (
          <EmptyState title={copy.emptyTitle} action={createLink}>
            {copy.emptyBody}
          </EmptyState>
        ) : (
          <IntegrationList label={copy.list}>
            {providers.map((provider) => (
              <IntegrationListItem
                href={`${listHref}/${provider.id}`}
                key={provider.id}
                meta={formatMessage(copy.meta, { count: provider.linkedIdentityCount, issuer: provider.issuer })}
                name={provider.displayName}
                state={provider.state}
              />
            ))}
          </IntegrationList>
        )}
      </Panel>
    </Page>
  );
}

export function NewOidcProvider() {
  const copy = useMessages().admin.oidcProviders.console;
  const back = { href: listHref, label: copy.title };
  const { busy, create, error } = useNewOidcProvider();
  return (
    <Page>
      <PageHeader back={back} title={copy.add} description={copy.newDescription} />
      <PageForm>
        <Panel>
          <form className="grid gap-5" onSubmit={create} aria-busy={busy}>
            <TextField
              label={copy.name}
              description={copy.nameDescription}
              name="displayName"
              maxLength={200}
              required
              disabled={busy}
            />
            <TextField
              label={copy.issuerLabel}
              description={copy.issuerDescription}
              name="issuer"
              type="url"
              maxLength={2048}
              required
              disabled={busy}
              placeholder="https://id.example.com"
            />
            <TextField
              label={copy.clientId}
              description={copy.clientIdDescription}
              name="clientId"
              maxLength={1024}
              required
              disabled={busy}
              autoComplete="off"
            />
            <TextField
              label={copy.clientSecret}
              description={copy.secretDescription}
              name="clientSecret"
              type="password"
              autoComplete="new-password"
              maxLength={4096}
              required
              disabled={busy}
            />
            {error === undefined ? null : <AdminNotice tone="danger">{error}</AdminNotice>}
            <Button className="justify-self-start max-[40rem]:w-full" type="submit" variant="primary" disabled={busy}>
              {busy ? copy.saving : copy.saveContinue}
            </Button>
          </form>
        </Panel>
      </PageForm>
    </Page>
  );
}

export function OidcProviderDetail({ initialProvider }: { readonly initialProvider: OidcProvider }) {
  const t = useMessages();
  const copy = t.admin.oidcProviders.console;
  const back = { href: listHref, label: copy.title };
  const screen = useOidcProvider(initialProvider);
  const { busy, callbackUrl, feedback, provider } = screen;
  const active = provider.state === "active";
  return (
    <Page aria-busy={busy}>
      <PageHeader back={back} title={provider.displayName} />
      <PageForm>
        <OidcProviderStatus {...screen} />

        <Panel title={copy.connection}>
          {active ? (
            <IntegrationFacts
              items={[
                { label: copy.issuer, value: provider.issuer },
                { label: copy.clientId, value: provider.clientId },
                { label: copy.redirect, value: callbackUrl }
              ]}
            />
          ) : (
            <form className="grid gap-5" onSubmit={screen.update}>
              <SavedTextField
                label={copy.name}
                name="displayName"
                savedValue={provider.displayName}
                required
                disabled={busy}
              />
              <SavedTextField
                label={copy.clientId}
                name="clientId"
                savedValue={provider.clientId}
                required
                disabled={busy}
              />
              <IntegrationFacts items={[{ label: copy.issuer, value: provider.issuer }]} />
              <p className="m-0 text-sm text-muted-foreground">{copy.changeIssuer}</p>
              <AdminAreaNotice area="details" feedback={feedback} />
              <Button className="justify-self-start max-[40rem]:w-full" type="submit" disabled={busy}>
                {copy.saveConnection}
              </Button>
            </form>
          )}
        </Panel>

        {active ? null : (
          <Panel title={copy.rotateTitle} description={copy.rotateDescription}>
            <form className="grid gap-5" onSubmit={screen.rotate}>
              <TextField
                label={copy.newSecret}
                description={copy.secretDescription}
                name="clientSecret"
                type="password"
                autoComplete="new-password"
                maxLength={4096}
                required
                disabled={busy}
              />
              <AdminAreaNotice area="secret" feedback={feedback} />
              <Button className="justify-self-start max-[40rem]:w-full" type="submit" disabled={busy}>
                {copy.rotate}
              </Button>
            </form>
          </Panel>
        )}

        <IntegrationCaDisclosure type="oidc" integrationId={provider.id} />
        <IntegrationTechnicalDetails
          items={[
            { label: copy.id, value: provider.id },
            { label: copy.updated, value: formatIntegrationDate(provider.updatedAt, t) },
            { label: copy.configVersion, value: provider.configVersion },
            { label: copy.secretVersion, value: provider.secretVersion }
          ]}
        />

        <Panel tone="danger" title={copy.deleteTitle} description={copy.deleteDescription}>
          <DeletionControl provider={provider} busy={busy} onDelete={() => screen.openDialog("delete")} />
          <AdminAreaNotice area="danger" feedback={feedback} />
        </Panel>
      </PageForm>
      <ConfirmationDialog
        busy={busy}
        open={screen.dialog === "disable"}
        title={formatMessage(copy.disableConfirmTitle, { name: provider.displayName })}
        description={formatMessage(copy.disableConfirmDescription, { count: provider.linkedIdentityCount })}
        confirmLabel={busy ? copy.disabling : copy.disable}
        onCancel={screen.closeDialog}
        onConfirm={screen.disable}
      />
      <ConfirmationDialog
        busy={busy}
        open={screen.dialog === "delete"}
        title={formatMessage(copy.deleteConfirmTitle, { name: provider.displayName })}
        description={copy.deleteConfirmDescription}
        confirmLabel={busy ? copy.deleting : copy.deleteTitle}
        onCancel={screen.closeDialog}
        onConfirm={screen.remove}
      />
    </Page>
  );
}

function OidcProviderStatus({
  activate,
  busy,
  callbackUrl,
  feedback,
  openDialog,
  provider
}: ReturnType<typeof useOidcProvider>) {
  const copy = useMessages().admin.oidcProviders.console;
  if (provider.state === "active") {
    return (
      <IntegrationStatus
        state="active"
        title={copy.activeTitle}
        description={formatMessage(copy.activeDescription, { count: provider.linkedIdentityCount })}
        actions={
          <Button disabled={busy} onClick={() => openDialog("disable")}>
            {copy.disable}
          </Button>
        }
      >
        <AdminAreaNotice area="status" feedback={feedback} />
      </IntegrationStatus>
    );
  }
  return (
    <IntegrationStatus
      state="disabled"
      title={copy.checkTitle}
      description={copy.checkDescription}
      actions={
        <Button variant="primary" disabled={busy} onClick={activate}>
          {copy.activate}
        </Button>
      }
    >
      {callbackUrl === undefined ? null : <CopyableValue label={copy.redirectLabel} value={callbackUrl} />}
      <AdminAreaNotice area="status" feedback={feedback} />
    </IntegrationStatus>
  );
}

function DeletionControl({
  busy,
  onDelete,
  provider
}: {
  readonly busy: boolean;
  readonly onDelete: () => void;
  readonly provider: OidcProvider;
}) {
  const copy = useMessages().admin.oidcProviders.console;
  if (provider.state === "active") return <p className="m-0 text-sm text-muted-foreground">{copy.disableFirst}</p>;
  if (provider.linkedIdentityCount !== 0)
    return (
      <p className="m-0 text-sm text-muted-foreground">
        {formatMessage(copy.linked, { count: provider.linkedIdentityCount })}
      </p>
    );
  return (
    <Button className="justify-self-start max-[40rem]:w-full" variant="danger" disabled={busy} onClick={onDelete}>
      {copy.delete}
    </Button>
  );
}
