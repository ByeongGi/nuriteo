import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { relativeTimeLabel } from "#src/lib/relative-time.ts";
import { readStudioShellSources } from "../studio/shell-sources.ts";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const dialog = read("src/components/ui/confirmation-dialog.tsx");
const guard = read("src/components/unsaved-changes-guard.tsx");
const ide = readStudioShellSources();
const fileSearch = read("src/projects/_hooks/use-project-file-search.ts");

assert.match(dialog, /@base-ui\/react\/alert-dialog/u);
assert.match(dialog, /<AlertDialog\.Root/u);
assert.match(dialog, /<AlertDialog\.Title/u);
assert.match(dialog, /<AlertDialog\.Description/u);
assert.match(dialog, /initialFocus=\{cancelRef\}/u);
assert.doesNotMatch(dialog, /addEventListener|FOCUSABLE_ELEMENTS|previouslyFocused/u);
assert.match(guard, /beforeunload/u);
assert.match(guard, /document\.addEventListener\("click"/u);
assert.match(guard, /<ConfirmationDialog/u);
for (const form of [
  "src/app/(admin)/admin/operations/backups/_components/backup-policy-form.tsx",
  "src/app/(admin)/admin/system/settings/_components/setting-editor.tsx",
  "src/app/(authenticated)/account/notifications/_components/notification-preferences-form.tsx"
])
  assert.match(read(form), /<UnsavedChangesGuard when=/u, `${form} must warn before losing changes`);

const now = Date.parse("2026-10-05T12:00:00Z");
assert.equal(
  relativeTimeLabel("2026-10-05T12:00:05Z", now),
  "방금 전",
  "a server clock slightly ahead is not the future"
);
assert.equal(relativeTimeLabel("2026-10-05T11:01:00Z", now), "59분 전");
assert.equal(relativeTimeLabel("2026-10-05T11:00:00Z", now), "1시간 전");
assert.equal(relativeTimeLabel("2026-10-03T12:00:00Z", now), "2일 전");
assert.equal(relativeTimeLabel("2026-09-01T16:00:00Z", now), "2026. 9. 2.", "older dates follow Korean time");
assert.match(ide, /<UnsavedChangesGuard[^>]+when=\{hasUnpublishedChanges \|\| hasUnsavedEditorChange\}/u);
assert.match(ide, /<ConfirmationDialog/u);
assert.match(ide, /useProjectFileSearch/u);
assert.match(ide, /visibleStudioExplorerFiles/u);
assert.match(fileSearch, /useDeferredValue\(query\)/u);
assert.match(fileSearch, /selectedFileIsVisible/u);

console.log("UI safety and project file-search contracts ok");

function read(relative: string): string {
  return fs.readFileSync(path.join(webRoot, relative), "utf8");
}
