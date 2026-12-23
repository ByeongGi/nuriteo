"use client";

import type { AdminSetting, AdminSettingCollection, AdminStatus } from "@nuriteo/api-client";
import Link from "next/link";
import { tv } from "tailwind-variants";

import {
  Details,
  Disclosure,
  Row,
  Rows,
  StatusSummary
} from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { SettingEditor } from "#src/app/(admin)/admin/system/settings/_components/setting-editor.tsx";
import { useAdminSettings } from "#src/app/(admin)/admin/system/settings/_hooks/use-admin-settings.ts";
import {
  applyModeLabel,
  settingCategories,
  settingCategory,
  settingDescriptor,
  settingValueLabel
} from "#src/app/(admin)/admin/system/settings/_utils/setting-copy.ts";
import { Badge } from "#src/components/ui/badge.tsx";
import { Button } from "#src/components/ui/button.tsx";
import { EmptyState } from "#src/components/ui/empty-state.tsx";
import { SelectField } from "#src/components/ui/field.tsx";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { SearchField } from "#src/components/ui/search-field.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";

const settingsStyles = tv({
  slots: {
    layout: "grid grid-cols-[13rem_minmax(0,1fr)] items-start gap-6 max-[64rem]:grid-cols-1",
    finder: "grid min-w-0 gap-3",
    categories: "grid gap-0.5 max-[64rem]:hidden",
    category:
      "justify-start font-normal text-muted-foreground aria-[current=true]:bg-active aria-[current=true]:font-semibold aria-[current=true]:text-foreground",
    groups: "grid min-w-0 gap-6",
    value: "text-sm font-medium text-foreground"
  }
});

const css = settingsStyles();

export function AdminSettings({
  initialCategory,
  settings,
  status
}: {
  readonly initialCategory: string | undefined;
  readonly settings: AdminSettingCollection;
  readonly status: AdminStatus;
}) {
  const t = useMessages();
  const copy = t.admin.settings.page;
  const groups = settingCategories(t)
    .map((category) => ({
      ...category,
      settings: settings.items.filter((setting) => settingCategory(setting) === category.value)
    }))
    .filter((group) => group.settings.length > 0);
  const firstCategory =
    groups.find((group) => group.value === initialCategory)?.value ?? groups[0]?.value ?? "security";
  const { category, onCategory, onQueryChange, onRestartRequired, query, restartRequired } = useAdminSettings(
    status,
    firstCategory
  );
  const normalizedQuery = query.trim().toLocaleLowerCase(t.admin.format.numberLocale);
  const searching = normalizedQuery.length > 0;
  const isVisible = (setting: AdminSetting) =>
    searching ? matches(setting, normalizedQuery, t) : settingCategory(setting) === category;

  return (
    <Page>
      <PageHeader title={copy.title} description={copy.description} />
      {restartRequired ? (
        <StatusSummary
          badge={copy.restartBadge}
          tone="warning"
          title={copy.restartTitle}
          description={copy.restartDescription}
        />
      ) : null}
      <div className={css.layout()}>
        <div className={css.finder()}>
          <SearchField label={copy.search} placeholder={copy.search} value={query} onChange={onQueryChange} />
          <nav aria-label={copy.categoriesLabel} className={css.categories()}>
            {groups.map((group) => (
              <Button
                aria-current={!searching && group.value === category}
                className={css.category()}
                key={group.value}
                type="button"
                variant="ghost"
                onClick={() => onCategory(group.value)}
              >
                {group.label}
              </Button>
            ))}
          </nav>
          {searching ? null : (
            <SelectField
              className="min-[64rem]:hidden"
              label={copy.categoriesLabel}
              labelHidden
              options={groups}
              value={category}
              onValueChange={onCategory}
            />
          )}
        </div>
        <div className={css.groups()}>
          {searching && !settings.items.some(isVisible) ? (
            <Panel>
              <EmptyState title={copy.noResultsTitle}>{copy.noResultsBody}</EmptyState>
            </Panel>
          ) : null}
          {/* Every editor stays mounted so switching categories or searching keeps unsaved values. */}
          {groups.map((group) => (
            <div hidden={!group.settings.some(isVisible)} key={group.value}>
              <Panel flush title={group.label} description={groupNote(group.value, t)}>
                <ul className="m-0 list-none p-0 [&>li:not([hidden])~li]:border-t [&>li]:border-border">
                  {group.settings.map((setting) => (
                    <li hidden={!isVisible(setting)} key={setting.key}>
                      <SettingEntry setting={setting} onRestartRequired={onRestartRequired} />
                    </li>
                  ))}
                </ul>
              </Panel>
            </div>
          ))}
          <TechnicalDetails settings={settings.items.filter(isVisible)} status={status} />
        </div>
      </div>
    </Page>
  );
}

function SettingEntry({
  onRestartRequired,
  setting
}: {
  readonly onRestartRequired: () => void;
  readonly setting: AdminSetting;
}) {
  const t = useMessages();
  const copy = t.admin.settings.page;
  const descriptor = settingDescriptor(setting, t);
  const value = <span className={css.value()}>{settingValueLabel(setting, setting.value, t)}</span>;
  if (setting.key === "security.mfa_enforcement" || setting.key === "security.mfa_grace_period_days") {
    return (
      <Rows>
        <Row title={descriptor.label} description={descriptor.description}>
          {value}
          <Button
            aria-label={formatMessage(copy.changeInPolicy, { label: descriptor.label })}
            render={<Link href="/admin/authentication/mfa" />}
          >
            {copy.policyLink}
          </Button>
        </Row>
      </Rows>
    );
  }
  if (settingCategory(setting) === "smtp")
    return (
      <Rows>
        <Row title={descriptor.label} description={descriptor.description}>
          {value}
        </Row>
      </Rows>
    );
  if (setting.policyCategory === null) {
    return (
      <Rows>
        <Row title={descriptor.label} description={descriptor.description}>
          {value}
          <Badge size="sm" tone="warning" variant="status">
            {copy.webUpdate}
          </Badge>
        </Row>
      </Rows>
    );
  }
  return <SettingEditor descriptor={descriptor} initial={setting} onRestartRequired={onRestartRequired} />;
}

function TechnicalDetails({
  settings,
  status
}: {
  readonly settings: readonly AdminSetting[];
  readonly status: AdminStatus;
}) {
  const t = useMessages();
  const copy = t.admin.settings.page;
  return (
    <Disclosure title={copy.technical}>
      <Details
        items={[
          { label: copy.installedVersion, value: status.releaseVersion },
          { label: copy.schemaVersion, value: status.schemaVersion },
          {
            label: copy.registryVersion,
            value: formatMessage(copy.registryValue, {
              count: status.settingCount,
              version: status.settingRegistryVersion
            })
          },
          ...settings.map((setting) => ({
            label: settingDescriptor(setting, t).label,
            value: (
              <>
                <code>{setting.key}</code>
                <br />
                {formatMessage(copy.versionSuffix, {
                  mode: applyModeLabel(setting.applyMode, t),
                  version: setting.version
                })}
              </>
            )
          }))
        ]}
      />
    </Disclosure>
  );
}

function groupNote(category: string, t: Messages): string | undefined {
  const copy = t.admin.settings.page;
  if (category === "smtp") return copy.smtpNote;
  if (category === "unsupported") return copy.unsupportedNote;
  return undefined;
}

function matches(setting: AdminSetting, query: string, t: Messages): boolean {
  const { description, label } = settingDescriptor(setting, t);
  return `${label} ${description} ${setting.key}`.toLocaleLowerCase(t.admin.format.numberLocale).includes(query);
}
