"use client";

import type { RegistryConfiguration, RegistryConnection, RegistryScopeRoute } from "@nuriteo/api-client";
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
import { IntegrationCaDisclosure } from "@/app/(admin)/admin/_components/integration-ca-console.tsx";
import { SavedTextField } from "@/app/(admin)/admin/_components/saved-text-field.tsx";
import {
  useNewRegistry,
  useRegistry
} from "@/app/(admin)/admin/integrations/registries/_hooks/use-registry-console.ts";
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
import type { Messages } from "#src/i18n/messages/index.ts";

const listHref = "/admin/integrations/registries";

export function RegistryList({ configuration }: { readonly configuration: RegistryConfiguration }) {
  const t = useMessages();
  const copy = t.admin.registries.console;
  const registries = configuration.items;
  const missingDefault =
    registries.some((registry) => registry.state === "active") && !registries.some((registry) => registry.isDefault);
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
        actions={registries.length === 0 ? undefined : createLink}
      />
      {missingDefault ? <AdminNotice tone="warning">{copy.missingDefault}</AdminNotice> : null}
      <Panel flush>
        {registries.length === 0 ? (
          <EmptyState title={copy.emptyTitle} action={createLink}>
            {copy.emptyBody}
          </EmptyState>
        ) : (
          <IntegrationList label={copy.list}>
            {registries.map((registry) => (
              <IntegrationListItem
                href={`${listHref}/${registry.id}`}
                key={registry.id}
                meta={registryMeta(registry, configuration.scopes, copy)}
                name={registry.displayName}
                state={registry.state}
              />
            ))}
          </IntegrationList>
        )}
      </Panel>
    </Page>
  );
}

export function NewRegistry() {
  const copy = useMessages().admin.registries.console;
  const back = { href: listHref, label: copy.title };
  const { busy, create, error } = useNewRegistry();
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
              label={copy.url}
              description={copy.urlDescription}
              name="baseUrl"
              type="url"
              maxLength={2048}
              required
              disabled={busy}
              placeholder="https://registry.example.com"
            />
            <TextField
              label={copy.token}
              description={copy.tokenDescription}
              name="token"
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

export function RegistryDetail({
  initialRegistry,
  initialScopes
}: {
  readonly initialRegistry: RegistryConnection;
  readonly initialScopes: readonly RegistryScopeRoute[];
}) {
  const t = useMessages();
  const copy = t.admin.registries.console;
  const back = { href: listHref, label: copy.title };
  const screen = useRegistry(initialRegistry, initialScopes);
  const { busy, feedback, registry, scopes } = screen;
  const active = registry.state === "active";
  return (
    <Page aria-busy={busy}>
      <PageHeader back={back} title={registry.displayName} />
      <PageForm>
        <RegistryStatus {...screen} />
        {active || scopes.length > 0 ? <RegistryScopes {...screen} /> : null}

        <Panel title={copy.connection}>
          {active ? (
            <IntegrationFacts
              items={[
                { label: copy.url, value: registry.baseUrl },
                { label: copy.lastChecked, value: formatIntegrationDate(registry.validatedAt, t) }
              ]}
            />
          ) : (
            <form className="grid gap-5" onSubmit={screen.rename}>
              <SavedTextField
                label={copy.name}
                name="displayName"
                savedValue={registry.displayName}
                maxLength={200}
                required
                disabled={busy}
              />
              <IntegrationFacts items={[{ label: copy.url, value: registry.baseUrl }]} />
              <p className="m-0 text-sm text-muted-foreground">{copy.changeUrl}</p>
              <AdminAreaNotice area="details" feedback={feedback} />
              <Button className="justify-self-start max-[40rem]:w-full" type="submit" disabled={busy}>
                {copy.saveName}
              </Button>
            </form>
          )}
        </Panel>

        {active ? null : (
          <Panel title={copy.rotateTitle} description={copy.rotateDescription}>
            <form className="grid gap-5" onSubmit={screen.rotate}>
              <TextField
                label={copy.newToken}
                description={copy.newTokenDescription}
                name="token"
                type="password"
                autoComplete="new-password"
                maxLength={4096}
                required
                disabled={busy}
              />
              <AdminAreaNotice area="token" feedback={feedback} />
              <Button className="justify-self-start max-[40rem]:w-full" type="submit" disabled={busy}>
                {copy.rotate}
              </Button>
            </form>
          </Panel>
        )}

        <IntegrationCaDisclosure type="registry" integrationId={registry.id} />
        <IntegrationTechnicalDetails
          items={[
            { label: copy.id, value: registry.id },
            { label: copy.lastChecked, value: formatIntegrationDate(registry.validatedAt, t) },
            { label: copy.configVersion, value: registry.configVersion },
            { label: copy.tokenVersion, value: registry.credentialVersion }
          ]}
        />

        <Panel tone="danger" title={copy.deleteTitle} description={copy.deleteDescription}>
          {active ? (
            <p className="m-0 text-sm text-muted-foreground">{copy.disableFirst}</p>
          ) : (
            <Button
              className="justify-self-start max-[40rem]:w-full"
              variant="danger"
              disabled={busy}
              onClick={() => screen.openDialog("delete")}
            >
              {copy.delete}
            </Button>
          )}
          <AdminAreaNotice area="danger" feedback={feedback} />
        </Panel>
      </PageForm>
      <ConfirmationDialog
        busy={busy}
        open={screen.dialog === "disable"}
        title={formatMessage(copy.disableTitle, { name: registry.displayName })}
        description={disableConsequence(registry, scopes, copy)}
        confirmLabel={busy ? copy.disabling : copy.disable}
        onCancel={screen.closeDialog}
        onConfirm={screen.disable}
      />
      <ConfirmationDialog
        busy={busy}
        open={screen.dialog === "delete"}
        title={formatMessage(copy.deleteConfirmTitle, { name: registry.displayName })}
        description={formatMessage(copy.deleteConfirmDescription, { count: scopes.length })}
        confirmLabel={busy ? copy.deleting : copy.deleteTitle}
        onCancel={screen.closeDialog}
        onConfirm={screen.remove}
      />
    </Page>
  );
}

function RegistryStatus({
  activate,
  busy,
  feedback,
  openDialog,
  registry,
  setDefault
}: ReturnType<typeof useRegistry>) {
  const copy = useMessages().admin.registries.console;
  if (registry.state !== "active") {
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
        <AdminAreaNotice area="status" feedback={feedback} />
      </IntegrationStatus>
    );
  }
  const disableButton = (
    <Button disabled={busy} onClick={() => openDialog("disable")}>
      {copy.disable}
    </Button>
  );
  if (registry.isDefault) {
    return (
      <IntegrationStatus
        state="active"
        title={copy.defaultTitle}
        description={copy.defaultDescription}
        actions={disableButton}
      >
        <AdminAreaNotice area="status" feedback={feedback} />
      </IntegrationStatus>
    );
  }
  return (
    <IntegrationStatus
      state="active"
      title={copy.scopedTitle}
      description={copy.scopedDescription}
      actions={
        <>
          <Button disabled={busy} onClick={setDefault}>
            {copy.setDefault}
          </Button>
          {disableButton}
        </>
      }
    >
      <AdminAreaNotice area="status" feedback={feedback} />
    </IntegrationStatus>
  );
}

function RegistryScopes({ busy, feedback, mapScope, registry, scopes }: ReturnType<typeof useRegistry>) {
  const copy = useMessages().admin.registries.console;
  return (
    <Panel title={copy.scopes} description={copy.scopesDescription}>
      {scopes.length === 0 ? null : (
        <ul aria-label={copy.scopeList} className="m-0 grid list-none divide-y divide-border p-0">
          {scopes.map((route) => (
            <li className="py-2.5 font-mono text-sm first:pt-0 last:pb-0" key={route.scope}>
              {route.scope}
            </li>
          ))}
        </ul>
      )}
      {registry.state === "active" ? (
        <form className="grid gap-5" onSubmit={mapScope}>
          <TextField
            label={copy.addScope}
            description={copy.addScopeDescription}
            name="scope"
            placeholder="@company"
            maxLength={65}
            required
            disabled={busy}
            autoComplete="off"
          />
          <AdminAreaNotice area="scopes" feedback={feedback} />
          <Button className="justify-self-start max-[40rem]:w-full" type="submit" disabled={busy}>
            {copy.mapScope}
          </Button>
        </form>
      ) : (
        <AdminNotice tone="warning">{copy.inactiveScopes}</AdminNotice>
      )}
    </Panel>
  );
}

function registryMeta(
  registry: RegistryConnection,
  routes: readonly RegistryScopeRoute[],
  copy: Messages["admin"]["registries"]["console"]
): string {
  const scopes = routes.filter((route) => route.connectionId === registry.id).map((route) => route.scope);
  return [
    registry.isDefault ? copy.default : undefined,
    registry.baseUrl,
    scopes.length === 0 ? undefined : scopes.join(", ")
  ]
    .filter((part) => part !== undefined)
    .join(" · ");
}

function disableConsequence(
  registry: RegistryConnection,
  scopes: readonly RegistryScopeRoute[],
  copy: Messages["admin"]["registries"]["console"]
): string {
  const scopeText =
    scopes.length === 0
      ? ""
      : formatMessage(copy.scopeBlocked, { scopes: scopes.map((route) => route.scope).join(", ") });
  const defaultText = registry.isDefault ? copy.defaultCleared : "";
  return `${scopeText}${defaultText}${copy.keptOnDisable}`;
}
