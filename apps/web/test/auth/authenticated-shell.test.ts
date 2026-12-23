import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Workspace } from "@nuriteo/api-client";

import {
  resolveWorkspaceSelection,
  workspaceOwnerLabel,
  workspacePlaceLabel
} from "../../src/lib/workspace-selection.ts";
import { localizeSource } from "../i18n/localized-source.ts";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const personal = workspace(
  "user",
  "Personal Workspace",
  "0199ee6c-c777-7000-8000-000000004001",
  "0199ee6c-c777-7000-8000-000000004002"
);
const organization = workspace(
  "organization",
  "Platform Team",
  "0199ee6c-c777-7000-8000-000000004003",
  "0199ee6c-c777-7000-8000-000000004004"
);

testSelectionContract();
testRequestScopedAuthenticatedBoundary();
testAccessibleStateContract();

function testSelectionContract(): void {
  assert.equal(resolveWorkspaceSelection([organization, personal], undefined), personal.storageScopeId);
  assert.equal(
    resolveWorkspaceSelection([personal, organization], organization.storageScopeId),
    organization.storageScopeId
  );
  assert.equal(resolveWorkspaceSelection([personal], "unknown"), personal.storageScopeId);
  assert.equal(resolveWorkspaceSelection([personal], [personal.storageScopeId]), personal.storageScopeId);
  assert.equal(resolveWorkspaceSelection([], undefined), undefined);
  assert.equal(workspaceOwnerLabel(personal), "개인");
  assert.equal(workspaceOwnerLabel(organization), "조직");
  assert.equal(workspacePlaceLabel(personal), "개인 작업 공간");
  assert.equal(workspacePlaceLabel(organization), "팀과 공유하는 작업 공간");
}

function testRequestScopedAuthenticatedBoundary(): void {
  const layout = read("src/app/(authenticated)/layout.tsx");
  const page = read("src/app/(authenticated)/workspaces/page.tsx");

  assert.match(layout, /await createServerApiClient\(\)/u);
  assert.match(layout, /getCurrentUser\(client\)/u);
  assert.ok(
    layout.indexOf('redirect("/mfa")') < layout.indexOf("workspaceRequest,"),
    "a Session waiting for its second factor is sent to /mfa before the refused workspace request is awaited"
  );
  assert.match(layout, /getCurrentWorkspaces\(client\)/u);
  assert.match(layout, /workspaces=\{workspaces\}/u);
  assert.match(layout, /<Suspense fallback=\{<AppShellLoading/u);
  assert.match(layout, /<AppShell\n/u);
  assert.match(layout, /isExplicitlySignedOut\(error\)/u);
  assert.match(layout, /redirect\(signInHref\(requestPath\)\)/u);
  assert.match(page, /await createServerApiClient\(\)/u);
  assert.match(page, /await getCurrentWorkspaces\(client\)/u);
  assert.match(page, /워크스페이스를 일시적으로 사용할 수 없습니다/u);
  assert.doesNotMatch(`${layout}\n${page}`, /cache\(|globalThis\.|mock|localStorage|sessionStorage/u);
  assert.doesNotMatch(`${layout}\n${page}`, /["']use client["']/u);
}

function testAccessibleStateContract(): void {
  const page = read("src/app/(authenticated)/workspaces/page.tsx");
  const catalog = read("src/app/(authenticated)/workspaces/_components/workspace-catalog.tsx");
  const newWorkspace = read("src/app/(authenticated)/workspaces/new/page.tsx");
  const loading = read("src/app/(authenticated)/workspaces/loading.tsx");
  const sharedLoading = read("src/app/_components/workspace-page-loading.tsx");
  const shell = read("src/app/_components/app-shell.tsx");
  const accountMenu = read("src/app/_components/account-menu.tsx");
  const switcher = read("src/app/_components/workspace-switcher.tsx");
  const navigation = read("src/app/_components/app-navigation.tsx");
  const workspaceNavigation = read("src/app/(workspace)/_components/workspace-navigation.tsx");
  const workspaceLayout = read("src/app/(workspace)/workspaces/[workspaceId]/layout.tsx");
  const logout = read("src/app/(authenticated)/_hooks/use-logout-button.ts");

  assert.match(page, /<WorkspaceScreen/u);
  assert.match(catalog, /aria-label="워크스페이스 검색 및 필터"/u);
  assert.match(catalog, /<SegmentedControl/u);
  assert.match(catalog, /value=\{filter\}/u);
  assert.match(catalog, /onValueChange=\{setFilter\}/u);
  assert.match(catalog, /href: `\/workspaces\/\$\{encodeURIComponent\(workspace\.storageScopeId\)\}`/u);
  assert.match(catalog, /워크스페이스 열기/u);
  assert.match(catalog, /export function EmptyWorkspaceScreen/u);
  assert.match(catalog, /공유 워크스페이스 만들기/u);
  assert.match(catalog, /href="\/workspaces\/new\/organization"/u);
  assert.match(newWorkspace, /redirect\("\/workspaces\/new\/organization"\)/u);
  assert.doesNotMatch(catalog, /새 조직 만들기/u);
  assert.match(catalog, /접근 권한 다시 확인/u);
  assert.match(loading, /<WorkspacePageLoading/u);
  assert.match(sharedLoading, /aria-busy="true"/u);
  assert.match(sharedLoading, /aria-live="polite"/u);
  assert.match(loading, /워크스페이스를 불러오는 중/u);
  assert.match(shell, /<AccountMenu displayName=\{displayName\} email=\{email\}/u);
  assert.match(shell, /<WorkspaceSwitcher current=\{workspace\} workspaces=\{workspaces\} \/>/u);
  assert.match(shell, /area !== "admin" && isInstanceAdmin/u, "only instance administrators may see the admin entry");
  assert.match(
    shell,
    /<DialogTrigger [^>]+>(?:\s|<AppIcon [^>]*\/>)*메뉴\s*<\/DialogTrigger>/u,
    "narrow screens need a named menu button"
  );
  assert.match(navigation, /<nav aria-label=\{label\}/u);
  assert.match(navigation, /aria-current=\{item === current \? "page" : undefined\}/u);
  assert.match(workspaceNavigation, /label="워크스페이스 메뉴"/u);
  assert.match(workspaceNavigation, /label: "프로젝트"/u);
  assert.doesNotMatch(workspaceNavigation, /[?&]workspace=/u);
  assert.match(workspaceLayout, /item\.storageScopeId === workspaceId/u);
  assert.match(
    workspaceLayout,
    /if \(workspace === undefined\) redirect\("\/workspaces"\)/u,
    "a workspace outside the session must not render"
  );
  assert.match(switcher, /aria-label=\{formatMessage\("\{name\} \{kind\}, 워크스페이스 전환", \{ kind, name \}\)\}/u);
  assert.match(switcher, /href=\{`\/workspaces\/\$\{encodeURIComponent\(workspace\.storageScopeId\)\}`\}/u);
  assert.match(
    accountMenu,
    /aria-label=\{formatMessage\("\{name\} \{email\}, 계정 메뉴", \{ email, name: displayName \}\)\}/u
  );
  assert.match(accountMenu, /useLogoutButton\(\)/u);
  assert.match(accountMenu, /onClick=\{\(\) => void logout\(\)\}/u);
  assert.match(accountMenu, /\{error \? \(?\s*<p [^>]*role="alert">\s*\{error\}/u);
  assert.match(logout, /await deleteSession/u);
  assert.match(logout, /csrfToken: readCsrfCredential\(\)/u);
  assert.match(logout, /router\.replace\("\/sign-in"\)/u);
}

function workspace(
  ownerType: Workspace["ownerType"],
  displayLabel: string,
  ownerId: string,
  storageScopeId: string
): Workspace {
  return { displayLabel, ownerId, ownerType, storageScopeId };
}

function read(relativePath: string): string {
  return localizeSource(fs.readFileSync(path.join(webRoot, relativePath), "utf8"));
}
