import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import {
  isProjectPathWithinLimits,
  PROJECT_BUNDLE_MAX_BYTES,
  PROJECT_CONTENT_LIMITS
} from "@nuriteo/workspace-runtime/project-limits";

import {
  MAX_IMPORTED_PROJECT_FILE_BYTES,
  MAX_IMPORTED_PROJECT_FILES,
  MAX_IMPORTED_PROJECT_TOTAL_BYTES
} from "../../../../packages/workspace-runtime/src/controller-paths.ts";
import { PROJECT_IMPORT_LIMITS } from "../../src/projects/_utils/project-file-import.ts";
import { PROJECT_SIZE_LIMITS_TEXT } from "../../src/projects/_utils/project-limits.ts";
import {
  MAX_RESUME_FILE_BYTES,
  MAX_RESUME_FILES,
  MAX_RESUME_LOGICAL_BYTES,
  MAX_RESUME_PHYSICAL_BYTES
} from "../../src/resume/project-content.ts";

// The Studio opens what the server admits into a saved Project bundle. The
// server reads the same file (crates/nuriteo-server/src/save/admission.rs) and
// its Git tree limits are checked against it in git_operations/embedded.rs.
const contract = JSON.parse(
  await readFile(new URL("../../../../compat/project-bundle-admission-v1.json", import.meta.url), "utf8")
) as { defaults: Record<string, number> };

assert.deepEqual(
  {
    maxFiles: PROJECT_CONTENT_LIMITS.maxFiles,
    maxFileBytes: PROJECT_CONTENT_LIMITS.maxFileBytes,
    maxLogicalBytes: PROJECT_CONTENT_LIMITS.maxTotalBytes,
    maxDepth: PROJECT_CONTENT_LIMITS.maxDepth,
    maxPathBytes: PROJECT_CONTENT_LIMITS.maxPathBytes,
    maxSegmentBytes: PROJECT_CONTENT_LIMITS.maxSegmentBytes
  },
  contract.defaults
);

// Every layer on the open and import path uses those limits.
assert.equal(MAX_IMPORTED_PROJECT_FILES, contract.defaults.maxFiles);
assert.equal(MAX_IMPORTED_PROJECT_FILE_BYTES, contract.defaults.maxFileBytes);
assert.equal(MAX_IMPORTED_PROJECT_TOTAL_BYTES, contract.defaults.maxLogicalBytes);
assert.equal(MAX_RESUME_FILES, contract.defaults.maxFiles);
assert.equal(MAX_RESUME_FILE_BYTES, contract.defaults.maxFileBytes);
assert.equal(MAX_RESUME_LOGICAL_BYTES, contract.defaults.maxLogicalBytes);
assert.ok(
  MAX_RESUME_PHYSICAL_BYTES === PROJECT_BUNDLE_MAX_BYTES &&
    PROJECT_BUNDLE_MAX_BYTES > contract.defaults.maxLogicalBytes!
);
assert.equal(PROJECT_IMPORT_LIMITS.maxFiles, contract.defaults.maxFiles);
assert.equal(PROJECT_IMPORT_LIMITS.maxFileBytes, contract.defaults.maxFileBytes);
assert.equal(PROJECT_IMPORT_LIMITS.maxTotalBytes, contract.defaults.maxLogicalBytes);
assert.ok(PROJECT_IMPORT_LIMITS.maxArchiveBytes >= PROJECT_IMPORT_LIMITS.maxTotalBytes);
assert.equal(PROJECT_SIZE_LIMITS_TEXT, "파일 2,500개, 파일 하나 16MB, 전체 128MB");

// Paths follow the contract's path rules.
assert.equal(isProjectPathWithinLimits("src/app/page.tsx"), true);
assert.equal(isProjectPathWithinLimits(Array.from({ length: 32 }, () => "d").join("/")), true);
assert.equal(isProjectPathWithinLimits(Array.from({ length: 33 }, () => "d").join("/")), false);
assert.equal(isProjectPathWithinLimits(`${"a".repeat(255)}/${"b".repeat(254)}/c`), true);
assert.equal(isProjectPathWithinLimits(`${"a".repeat(255)}/${"b".repeat(254)}/cd`), false);
assert.equal(isProjectPathWithinLimits(`${"a".repeat(256)}/b`), false);
for (const unsafe of [
  "",
  "/etc/passwd",
  "C:/x",
  "a\\b",
  "a/../b",
  "a//b",
  "./a",
  "a\u0000b",
  "cafe\u0301",
  "a\ud800b"
]) {
  assert.equal(isProjectPathWithinLimits(unsafe), false, unsafe);
}

console.log("project limits match the server admission contract");
