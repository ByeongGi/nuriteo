// Writes src/help/help-content.generated.ts from the user docs in docs/user/, so the /help pages
// carry the same text as the repository's Markdown. With --check it only reports drift.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  collectHelpPages,
  GENERATED_HELP_CONTENT_PATH,
  renderHelpContentModule
} from "../src/help/help-content-build.ts";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const docsRoot = path.resolve(webRoot, "../../docs/user");
const outputPath = path.join(webRoot, GENERATED_HELP_CONTENT_PATH);

const pages = collectHelpPages((file) => {
  const filePath = path.join(docsRoot, file);
  return existsSync(filePath) ? readFileSync(filePath, "utf8") : undefined;
});
const module = renderHelpContentModule(pages);

if (process.argv.includes("--check")) {
  const current = existsSync(outputPath) ? readFileSync(outputPath, "utf8") : "";
  if (current !== module) {
    console.error(`${GENERATED_HELP_CONTENT_PATH} is out of date: run pnpm --filter @nuriteo/web help:content`);
    process.exit(1);
  }
  console.log(`help content ok (${pages.length} pages)`);
} else {
  writeFileSync(outputPath, module);
  console.log(`wrote ${GENERATED_HELP_CONTENT_PATH} (${pages.length} pages)`);
}
