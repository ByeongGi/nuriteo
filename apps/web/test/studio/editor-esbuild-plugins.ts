// What next.config.ts does for the editor's packages, for the editor browser tests' esbuild bundles.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { Plugin } from "esbuild";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const monacoRoot = fs.realpathSync(path.join(webRoot, "node_modules/monaco-editor"));

/** monaco-vim imports Monaco by file paths (`monaco-editor/esm/vs/editor/editor.api`) that monaco-editor's `exports` map does not list. */
export const monacoFilePaths: Plugin = {
  name: "monaco-file-paths",
  setup(build) {
    build.onResolve({ filter: /^monaco-editor\/esm\// }, (args) => ({
      path: path.join(monacoRoot, `${args.path.slice("monaco-editor/".length)}.js`.replace(/\.js\.js$/u, ".js"))
    }));
  }
};
