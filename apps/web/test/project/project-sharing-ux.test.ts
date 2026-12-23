import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  initialSharedPath,
  sharedFileView,
  workspaceFileList
} from "../../src/app/(public)/share/_utils/shared-files.ts";
import { projectDuplicateSchema } from "../../src/projects/_schema/project-duplicate.ts";
import {
  duplicateError,
  duplicateIdempotencyKey,
  suggestedDuplicateName,
  suggestedDuplicateSlug
} from "../../src/projects/_utils/project-duplicate.ts";
import { projectOriginSummary } from "../../src/projects/_utils/project-origin.ts";
import {
  shareExpiryChoice,
  shareExpiryInstant,
  shareLinkUrl,
  sortShareLinks
} from "../../src/projects/_utils/project-share-links.ts";
import { ApiError } from "../../src/services/http/api.ts";
import { localizeSource } from "../i18n/localized-source.ts";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ORGANIZATION_ID = "0199ee6c-c777-7000-8000-00000000a001";
const SOURCE_ID = "0199ee6c-c777-7000-8000-00000000a002";
const SCOPE_ID = "0199ee6c-c777-7000-8000-00000000a003";
const PUBLIC_ID = "ExESEhISEhISEhISEhISEhISEhISEhISEhISEhISEgA";
const encoder = new TextEncoder();

duplicateDefaultsAreValidInput();
duplicateErrorsExplainTheSource();
originLinksOnlyWhereTheViewerCanGo();
shareLinkHelpers();
sharedFilesOpenAFamiliarEntry();
uiContract();

function duplicateDefaultsAreValidInput(): void {
  assert.equal(suggestedDuplicateSlug("My App"), "my-app-copy");
  assert.equal(suggestedDuplicateSlug("한글 이름"), "project-copy");
  assert.ok(suggestedDuplicateSlug("x".repeat(80)).length <= 63);
  assert.equal(suggestedDuplicateName("앱"), "앱 복제본");
  assert.equal(suggestedDuplicateName("x".repeat(198)), "x".repeat(198));
  for (const name of ["My App", "x".repeat(80), "---"]) {
    assert.ok(
      projectDuplicateSchema.safeParse({ slug: suggestedDuplicateSlug(name), name: suggestedDuplicateName(name) })
        .success
    );
  }
  // The BFF only forwards 16-128 characters from [A-Za-z0-9._-].
  assert.match(duplicateIdempotencyKey(), /^[A-Za-z0-9._-]{16,128}$/u);
}

function duplicateErrorsExplainTheSource(): void {
  const notFound = new ApiError(404, undefined, undefined);
  assert.match(duplicateError(notFound, { kind: "share-link", token: `nrt_share_${"A".repeat(43)}` }), /폐기|만료/u);
  assert.match(
    duplicateError(notFound, {
      kind: "project",
      owner: { ownerType: "user", ownerId: SOURCE_ID },
      projectId: SOURCE_ID
    }),
    /권한/u
  );
}

function originLinksOnlyWhereTheViewerCanGo(): void {
  const workspaces = [
    { ownerType: "organization", ownerId: ORGANIZATION_ID, displayLabel: "Org", storageScopeId: SCOPE_ID }
  ] as const;
  const base = { duplicatedAt: "2026-12-01T00:00:00Z", sourcePublicId: null, sourceVersionNumber: null } as const;
  assert.deepEqual(
    projectOriginSummary(
      {
        ...base,
        kind: "project",
        sourceName: "Source",
        sourceProject: { id: SOURCE_ID, ownerType: "organization", ownerId: ORGANIZATION_ID }
      },
      workspaces
    ),
    { href: `/workspaces/${SCOPE_ID}/projects/${SOURCE_ID}/studio`, label: "Source" }
  );
  assert.deepEqual(
    projectOriginSummary({ ...base, kind: "project", sourceName: "Gone", sourceProject: null }, workspaces),
    { href: null, label: "Gone" }
  );
  assert.deepEqual(
    projectOriginSummary(
      {
        kind: "published-example",
        duplicatedAt: base.duplicatedAt,
        sourceName: null,
        sourceProject: null,
        sourcePublicId: PUBLIC_ID,
        sourceVersionNumber: 2
      },
      []
    ),
    { href: `/examples/${PUBLIC_ID}/versions/2`, label: "공개 예제 · 버전 2" }
  );
}

function shareLinkHelpers(): void {
  const now = Date.parse("2026-12-01T00:00:00.123Z");
  assert.equal(shareExpiryInstant("none", now), null);
  assert.equal(shareExpiryInstant("7", now), "2026-12-08T00:00:00Z");
  assert.equal(shareExpiryChoice("bogus"), "none");
  const token = `nrt_share_${"A".repeat(43)}`;
  assert.equal(shareLinkUrl("https://app.example", token), `https://app.example/share/${token}`);
  const link = {
    createdAt: "2026-12-01T00:00:00Z",
    createdByDisplayName: null,
    expiresAt: null,
    lastAccessedAt: null,
    revokedAt: null,
    scope: "anyone"
  } as const;
  assert.deepEqual(
    sortShareLinks([
      { ...link, id: "a", state: "revoked", revokedAt: "2026-12-02T00:00:00Z" },
      { ...link, id: "b", state: "active" }
    ]).map((item) => item.id),
    ["b", "a"]
  );
}

function sharedFilesOpenAFamiliarEntry(): void {
  const files = [
    { path: "logo.png", kind: "binary" as const, bytes: new Uint8Array([1, 2, 3]) },
    { path: "package.json", kind: "text" as const, bytes: encoder.encode("{}\n") },
    { path: "src/main.ts", kind: "text" as const, bytes: encoder.encode("export {};\n") }
  ];
  assert.equal(initialSharedPath(files), "package.json");
  assert.equal(initialSharedPath(files.filter((file) => file.path !== "package.json")), "src/main.ts");
  assert.deepEqual(sharedFileView(files, "logo.png"), { kind: "binary", sizeBytes: 3 });
  assert.deepEqual(sharedFileView(files, "src/main.ts"), { kind: "text", text: "export {};\n" });
  assert.deepEqual(sharedFileView(files, "nope"), { kind: "missing" });
  assert.deepEqual(workspaceFileList(files)[2], { kind: "text", name: "main.ts", path: "src/main.ts", sizeBytes: 11 });
}

function uiContract(): void {
  const read = (relative: string) => localizeSource(fs.readFileSync(path.join(webRoot, relative), "utf8"));
  const studio = read("src/app/(studio)/projects/[projectId]/studio/_components/project-studio-screen.tsx");
  assert.match(studio, /프로젝트 복제/u);
  assert.match(studio, /settings\/share/u);
  assert.match(read("src/app/(workspace)/workspaces/[workspaceId]/_components/project-list.tsx"), /프로젝트 복제/u);
  assert.match(
    read("src/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/layout.tsx"),
    /settings\/share/u
  );
  const viewer = read("src/app/(public)/share/_components/shared-project-viewer.tsx");
  assert.match(viewer, /canWrite=\{false\}/u);
  assert.match(viewer, /readOnly\n/u);
  const page = read("src/app/(public)/share/[token]/page.tsx");
  assert.match(page, /referrer: "no-referrer"/u);
  assert.match(page, /index: false/u);
  // The share token must stay a bearer secret in the page: never logged or put in analytics.
  assert.doesNotMatch(page, /console\./u);
}
