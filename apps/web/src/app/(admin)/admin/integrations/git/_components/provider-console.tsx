"use client";

import type { GitProviderAdmin, GitProviderKind } from "@nuriteo/api-client";
import Link from "next/link";
import type { FormEvent, ReactNode } from "react";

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
  useGitProvider,
  useGitProviderForm,
  useNewGitProvider
} from "@/app/(admin)/admin/integrations/git/_hooks/use-git-provider-console.ts";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { CheckboxField } from "@/components/ui/checkbox.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { SelectField, TextField } from "@/components/ui/field.tsx";
import { PageHeader } from "@/components/ui/page-header.tsx";
import { Page, PageForm } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import type { Messages } from "#src/i18n/messages/index.ts";

const listHref = "/admin/integrations/git";

const PROVIDER_KINDS = ["generic", "github", "github_enterprise", "gitlab", "gitlab_self_managed"] as const;

const OFFICIAL_PROVIDER_PRESETS = {
  github: {
    apiBaseUrl: "https://api.github.com",
    host: "github.com",
    oauthAuthorizationUrl: "https://github.com/login/oauth/authorize",
    oauthTokenUrl: "https://github.com/login/oauth/access_token",
    port: 443
  },
  gitlab: {
    apiBaseUrl: "https://gitlab.com/api/v4",
    host: "gitlab.com",
    oauthAuthorizationUrl: "https://gitlab.com/oauth/authorize",
    oauthTokenUrl: "https://gitlab.com/oauth/token",
    port: 443
  }
} as const;

export function GitProviderList({ providers }: { readonly providers: readonly GitProviderAdmin[] }) {
  const copy = useMessages().admin.gitProviders.console;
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
                meta={`${copy.kinds[provider.kind]} · ${serverAddress(provider)} · ${permissionLabel(provider, copy)}`}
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

export function NewGitProvider() {
  const copy = useMessages().admin.gitProviders.console;
  const back = { href: listHref, label: copy.title };
  const { busy, create, error } = useNewGitProvider();
  return (
    <Page>
      <PageHeader back={back} title={copy.add} description={copy.newDescription} />
      <PageForm>
        <Panel>
          <ProviderForm disabled={busy} onSubmit={create}>
            {error === undefined ? null : <AdminNotice tone="danger">{error}</AdminNotice>}
            <Button className="justify-self-start max-[40rem]:w-full" type="submit" variant="primary" disabled={busy}>
              {busy ? copy.saving : copy.saveContinue}
            </Button>
          </ProviderForm>
        </Panel>
      </PageForm>
    </Page>
  );
}

export function GitProviderDetail({ initialProvider }: { readonly initialProvider: GitProviderAdmin }) {
  const t = useMessages();
  const copy = t.admin.gitProviders.console;
  const back = { href: listHref, label: copy.title };
  const screen = useGitProvider(initialProvider);
  const { busy, feedback, provider } = screen;
  const active = provider.state === "active";
  return (
    <Page aria-busy={busy}>
      <PageHeader back={back} title={provider.displayName} />
      <PageForm>
        {active ? (
          <IntegrationStatus
            state="active"
            title={copy.activeTitle}
            description={formatMessage(copy.activeDescription, {
              time: formatIntegrationDate(provider.validatedAt, t)
            })}
            actions={
              <Button disabled={busy} onClick={() => screen.openDialog("disable")}>
                {copy.disable}
              </Button>
            }
          >
            <AdminAreaNotice area="status" feedback={feedback} />
          </IntegrationStatus>
        ) : (
          <IntegrationStatus
            state="disabled"
            title={copy.checkTitle}
            description={copy.checkDescription}
            actions={
              <Button variant="primary" disabled={busy} onClick={screen.activate}>
                {copy.activate}
              </Button>
            }
          >
            <AdminAreaNotice area="status" feedback={feedback} />
          </IntegrationStatus>
        )}

        <Panel title={copy.connection}>
          {active ? (
            <IntegrationFacts
              items={[
                { label: copy.kind, value: copy.kinds[provider.kind] },
                { label: copy.server, value: serverAddress(provider) },
                { label: copy.apiUrl, value: provider.apiBaseUrl },
                { label: copy.clientId, value: provider.oauthClientId ?? copy.unused },
                { label: copy.permissions, value: permissionLabel(provider, copy) }
              ]}
            />
          ) : (
            <ProviderForm provider={provider} disabled={busy} onSubmit={screen.update}>
              <AdminAreaNotice area="details" feedback={feedback} />
              <Button className="justify-self-start max-[40rem]:w-full" type="submit" disabled={busy}>
                {copy.saveConnection}
              </Button>
            </ProviderForm>
          )}
        </Panel>

        <IntegrationCaDisclosure type="git_provider" integrationId={provider.id} />
        <IntegrationTechnicalDetails
          items={[
            { label: copy.id, value: provider.id },
            { label: copy.configVersion, value: provider.configVersion },
            { label: copy.lastChecked, value: formatIntegrationDate(provider.validatedAt, t) }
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
        title={formatMessage(copy.disableConfirmTitle, { name: provider.displayName })}
        description={copy.disableConfirmDescription}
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

function ProviderForm({
  children,
  disabled,
  onSubmit,
  provider
}: {
  readonly children: ReactNode;
  readonly disabled: boolean;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  readonly provider?: GitProviderAdmin;
}) {
  const copy = useMessages().admin.gitProviders.console;
  const { kind, setKind } = useGitProviderForm(provider?.kind ?? "generic");
  return (
    <form className="grid gap-5" onSubmit={onSubmit} aria-busy={disabled}>
      <SavedTextField
        label={copy.name}
        description={copy.nameDescription}
        name="displayName"
        savedValue={provider?.displayName ?? ""}
        required
        maxLength={200}
        disabled={disabled}
      />
      {provider === undefined ? (
        <SelectField
          label={copy.kind}
          name="kind"
          options={PROVIDER_KINDS.map((value) => ({ value, label: copy.kinds[value] }))}
          value={kind}
          disabled={disabled}
          onValueChange={(nextValue) => setKind(nextValue as GitProviderKind)}
        />
      ) : (
        <IntegrationFacts
          items={[
            { label: copy.kind, value: copy.kinds[kind] },
            { label: copy.server, value: serverAddress(provider) }
          ]}
        />
      )}
      {kind === "github" || kind === "gitlab" ? (
        <OfficialServiceFields
          disabled={disabled}
          preset={OFFICIAL_PROVIDER_PRESETS[kind]}
          provider={provider}
          serviceName={copy.kinds[kind]}
        />
      ) : (
        <CustomServerFields disabled={disabled} provider={provider} usesOAuth={kind !== "generic"} />
      )}
      <fieldset className="m-0 grid min-w-0 gap-3 border-0 p-0">
        <legend className="mb-2 text-sm font-medium text-foreground">{copy.permissions}</legend>
        <CheckboxField
          name="allowsRead"
          label={copy.allowRead}
          description={copy.allowReadDescription}
          defaultChecked={provider?.allowsRead ?? true}
          disabled={disabled}
        />
        <CheckboxField
          name="allowsWrite"
          label={copy.allowWrite}
          description={copy.allowWriteDescription}
          defaultChecked={provider?.allowsWrite ?? false}
          disabled={disabled}
        />
      </fieldset>
      {children}
    </form>
  );
}

function OfficialServiceFields({
  disabled,
  preset,
  provider,
  serviceName
}: {
  readonly disabled: boolean;
  readonly preset: (typeof OFFICIAL_PROVIDER_PRESETS)[keyof typeof OFFICIAL_PROVIDER_PRESETS];
  readonly provider: GitProviderAdmin | undefined;
  readonly serviceName: string;
}) {
  const copy = useMessages().admin.gitProviders.console;
  return (
    <>
      <input type="hidden" name="host" value={preset.host} />
      <input type="hidden" name="port" value={preset.port} />
      <input type="hidden" name="apiBaseUrl" value={preset.apiBaseUrl} />
      <input type="hidden" name="oauthAuthorizationUrl" value={preset.oauthAuthorizationUrl} />
      <input type="hidden" name="oauthTokenUrl" value={preset.oauthTokenUrl} />
      <SavedTextField
        label={copy.clientId}
        description={formatMessage(copy.officialClientIdDescription, { host: preset.host, service: serviceName })}
        name="oauthClientId"
        savedValue={provider?.oauthClientId ?? ""}
        required
        maxLength={1024}
        disabled={disabled}
      />
    </>
  );
}

function CustomServerFields({
  disabled,
  provider,
  usesOAuth
}: {
  readonly disabled: boolean;
  readonly provider: GitProviderAdmin | undefined;
  readonly usesOAuth: boolean;
}) {
  const copy = useMessages().admin.gitProviders.console;
  return (
    <>
      {provider === undefined ? (
        <div className="grid grid-cols-[minmax(0,1fr)_7rem] items-start gap-3">
          <TextField
            label={copy.server}
            description={copy.hostDescription}
            name="host"
            required
            maxLength={253}
            disabled={disabled}
            placeholder="git.example.com"
          />
          <TextField
            label={copy.port}
            name="port"
            type="number"
            min="1"
            max="65535"
            defaultValue="443"
            required
            disabled={disabled}
          />
        </div>
      ) : null}
      <SavedTextField
        label={copy.apiUrl}
        description={copy.apiUrlDescription}
        name="apiBaseUrl"
        type="url"
        savedValue={provider?.apiBaseUrl ?? ""}
        required
        maxLength={2048}
        disabled={disabled}
        placeholder="https://git.example.com/api"
      />
      {usesOAuth ? (
        <>
          <SavedTextField
            label={copy.clientId}
            description={copy.clientIdDescription}
            name="oauthClientId"
            savedValue={provider?.oauthClientId ?? ""}
            required
            maxLength={1024}
            disabled={disabled}
          />
          <SavedTextField
            label={copy.authUrl}
            name="oauthAuthorizationUrl"
            type="url"
            savedValue={provider?.oauthAuthorizationUrl ?? ""}
            required
            maxLength={2048}
            disabled={disabled}
            placeholder="https://git.example.com/oauth/authorize"
          />
          <SavedTextField
            label={copy.tokenUrl}
            name="oauthTokenUrl"
            type="url"
            savedValue={provider?.oauthTokenUrl ?? ""}
            required
            maxLength={2048}
            disabled={disabled}
            placeholder="https://git.example.com/oauth/token"
          />
        </>
      ) : (
        <p className="m-0 text-sm text-muted-foreground">{copy.patNote}</p>
      )}
    </>
  );
}

function serverAddress(provider: GitProviderAdmin): string {
  return provider.port === 443 ? provider.host : `${provider.host}:${provider.port}`;
}

function permissionLabel(provider: GitProviderAdmin, copy: Messages["admin"]["gitProviders"]["console"]): string {
  if (provider.allowsWrite) return copy.readWrite;
  return provider.allowsRead ? copy.readOnly : copy.noPermission;
}
