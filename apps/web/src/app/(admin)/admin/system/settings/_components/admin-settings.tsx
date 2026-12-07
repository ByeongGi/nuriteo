"use client";

import type { AdminSetting, AdminSettingCollection, AdminStatus } from "@nuriteo/api-client";
import Link from "next/link";
import { tv } from "tailwind-variants";

import { Details, Disclosure, Row, Rows, StatusSummary } from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { SettingEditor } from "#src/app/(admin)/admin/system/settings/_components/setting-editor.tsx";
import { useAdminSettings } from "#src/app/(admin)/admin/system/settings/_hooks/use-admin-settings.ts";
import { applyModeLabel, SETTING_CATEGORIES, settingCategory, settingDescriptor, settingValueLabel } from "#src/app/(admin)/admin/system/settings/_utils/setting-copy.ts";
import { Badge } from "#src/components/ui/badge.tsx";
import { Button } from "#src/components/ui/button.tsx";
import { EmptyState } from "#src/components/ui/empty-state.tsx";
import { SelectField } from "#src/components/ui/field.tsx";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { SearchField } from "#src/components/ui/search-field.tsx";

const settingsStyles = tv({
  slots: {
    layout: "grid grid-cols-[13rem_minmax(0,1fr)] items-start gap-6 max-[64rem]:grid-cols-1",
    finder: "grid min-w-0 gap-3",
    categories: "grid gap-0.5 max-[64rem]:hidden",
    category: "justify-start font-normal text-muted-foreground aria-[current=true]:bg-active aria-[current=true]:font-semibold aria-[current=true]:text-foreground",
    groups: "grid min-w-0 gap-6",
    value: "text-sm font-medium text-foreground"
  }
});

const css = settingsStyles();

export function AdminSettings({ initialCategory, settings, status }: {
  readonly initialCategory: string | undefined;
  readonly settings: AdminSettingCollection;
  readonly status: AdminStatus;
}) {
  const groups = SETTING_CATEGORIES
    .map((category) => ({ ...category, settings: settings.items.filter((setting) => settingCategory(setting) === category.value) }))
    .filter((group) => group.settings.length > 0);
  const firstCategory = groups.find((group) => group.value === initialCategory)?.value ?? groups[0]?.value ?? "security";
  const { category, onCategory, onQueryChange, onRestartRequired, query, restartRequired } = useAdminSettings(status, firstCategory);
  const normalizedQuery = query.trim().toLocaleLowerCase("ko-KR");
  const searching = normalizedQuery.length > 0;
  const isVisible = (setting: AdminSetting) => searching ? matches(setting, normalizedQuery) : settingCategory(setting) === category;

  return (
    <Page>
      <PageHeader title="인스턴스 설정" description="서버 전체에 적용되는 기본값과 제한을 정합니다. 값을 바꾸면 영향을 먼저 보여 주고, 적용한 변경은 감사 로그에 남습니다." />
      {restartRequired ? (
        <StatusSummary badge="재시작 필요" tone="warning" title="서버를 다시 시작해야 적용되는 변경이 있습니다" description="다시 시작하기 전까지는 이전 값으로 작동합니다. 사용자가 적은 시간에 서버를 다시 시작하세요." />
      ) : null}
      <div className={css.layout()}>
        <div className={css.finder()}>
          <SearchField label="설정 검색" placeholder="설정 검색" value={query} onChange={onQueryChange} />
          <nav aria-label="설정 분류" className={css.categories()}>
            {groups.map((group) => (
              <Button aria-current={!searching && group.value === category} className={css.category()} key={group.value} type="button" variant="ghost" onClick={() => onCategory(group.value)}>{group.label}</Button>
            ))}
          </nav>
          {searching ? null : <SelectField className="min-[64rem]:hidden" label="설정 분류" labelHidden options={groups} value={category} onValueChange={onCategory} />}
        </div>
        <div className={css.groups()}>
          {searching && !settings.items.some(isVisible) ? (
            <Panel><EmptyState title="검색 결과가 없습니다">다른 이름으로 검색하거나 검색어를 지우고 분류에서 찾아보세요.</EmptyState></Panel>
          ) : null}
          {/* Every editor stays mounted so switching categories or searching keeps unsaved values. */}
          {groups.map((group) => (
            <div hidden={!group.settings.some(isVisible)} key={group.value}>
              <Panel flush title={group.label} description={groupNote(group.value)}>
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

function SettingEntry({ onRestartRequired, setting }: { readonly onRestartRequired: () => void; readonly setting: AdminSetting }) {
  const descriptor = settingDescriptor(setting);
  const value = <span className={css.value()}>{settingValueLabel(setting, setting.value)}</span>;
  if (setting.key === "security.mfa_enforcement" || setting.key === "security.mfa_grace_period_days") {
    return (
      <Rows>
        <Row title={descriptor.label} description={descriptor.description}>
          {value}
          <Button aria-label={`${descriptor.label} 정책 화면에서 변경`} render={<Link href="/admin/authentication/mfa" />}>정책 화면에서 변경</Button>
        </Row>
      </Rows>
    );
  }
  if (settingCategory(setting) === "smtp") return <Rows><Row title={descriptor.label} description={descriptor.description}>{value}</Row></Rows>;
  if (setting.policyCategory === null) {
    return <Rows><Row title={descriptor.label} description={descriptor.description}>{value}<Badge size="sm" tone="warning" variant="status">웹 업데이트 필요</Badge></Row></Rows>;
  }
  return <SettingEditor descriptor={descriptor} initial={setting} onRestartRequired={onRestartRequired} />;
}

function TechnicalDetails({ settings, status }: { readonly settings: readonly AdminSetting[]; readonly status: AdminStatus }) {
  return (
    <Disclosure title="기술 정보">
      <Details items={[
        { label: "설치된 버전", value: status.releaseVersion },
        { label: "데이터베이스 버전", value: status.schemaVersion },
        { label: "설정 형식 버전", value: `${status.settingRegistryVersion} (설정 ${status.settingCount}개)` },
        ...settings.map((setting) => ({
          label: settingDescriptor(setting).label,
          value: <><code>{setting.key}</code><br />{applyModeLabel(setting.applyMode)} · 변경 버전 {setting.version}</>
        }))
      ]} />
    </Disclosure>
  );
}

function groupNote(category: string): string | undefined {
  if (category === "smtp") return "현재 값을 확인만 할 수 있습니다. 변경은 서버 설정에서 합니다.";
  if (category === "unsupported") return "서버가 이 웹 화면보다 새 버전이어서 읽기 전용으로 표시합니다. 웹을 업데이트하면 변경할 수 있습니다.";
  return undefined;
}

function matches(setting: AdminSetting, query: string): boolean {
  const { description, label } = settingDescriptor(setting);
  return `${label} ${description} ${setting.key}`.toLocaleLowerCase("ko-KR").includes(query);
}
