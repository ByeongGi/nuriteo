/**
 * YAML in the editor: yaml-language-server in a worker (project-yaml.worker.ts) behind the LSP
 * client, started the first time a YAML file opens. Completion, hover, validation and the outline
 * come from the server; GitHub Actions, Compose, Dependabot, pnpm workspace and ESLint/Prettier
 * configs are validated against the vendored schemas. Formatting stays with the editor's Prettier.
 */
import type * as Monaco from "monaco-editor";

import { yamlSchemaAssociations } from "@/projects/_utils/project-editor-schemas.ts";
import { startLanguageClient } from "@/projects/_utils/project-lsp-client.ts";
import type { LanguageClient } from "@/projects/_utils/project-lsp-client.ts";

export const YAML_MARKER_OWNER = "yaml";

/** The settings yaml-language-server pulls with `workspace/configuration`, by section. */
export function yamlServerConfiguration(section: string | undefined): unknown {
  const yaml = {
    completion: true,
    customTags: [],
    format: { enable: false },
    hover: true,
    keyOrdering: false,
    kubernetesCRDStore: { enable: false },
    maxItemsComputed: 5000,
    schemaStore: { enable: false, url: "" },
    schemas: yamlSchemaAssociations(),
    validate: true
  };
  switch (section) {
    case "yaml":
      return yaml;
    case "[yaml]":
      return { "editor.formatOnType": false, "editor.insertSpaces": true, "editor.tabSize": 2 };
    case "editor":
      return { detectIndentation: true };
    case "http":
      return { proxy: "", proxyStrictSSL: false };
    case undefined:
      return { yaml };
    default:
      return null;
  }
}

let installed = false;
let client: LanguageClient | undefined;

export function installYamlLanguage(monaco: typeof Monaco): void {
  if (installed || typeof globalThis.Worker === "undefined") return;
  installed = true;
  const start = () => {
    if (client !== undefined) return;
    const worker = new Worker(new URL("./project-yaml.worker.ts", import.meta.url), {
      name: "yaml-language-server",
      type: "module"
    });
    worker.addEventListener("error", (event) => console.warn("YAML language server stopped", event.message));
    client = startLanguageClient(monaco, {
      configuration: yamlServerConfiguration,
      endpoint: worker,
      formatting: false,
      languageIds: ["yaml"],
      markerOwner: YAML_MARKER_OWNER
    });
    client.ready.catch((error: unknown) => console.warn("YAML language server failed to start", error));
  };
  const isYaml = (model: Monaco.editor.ITextModel) => model.getLanguageId() === "yaml";
  if (monaco.editor.getModels().some(isYaml)) {
    start();
    return;
  }
  const waiting = monaco.editor.onDidCreateModel((model) => {
    if (isYaml(model)) {
      waiting.dispose();
      start();
    }
  });
}
