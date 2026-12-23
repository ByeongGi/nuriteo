/**
 * Red Hat's yaml-language-server, run as a real LSP server in this worker: vscode-languageserver's
 * browser connection reads and writes `postMessage`, which project-lsp-client.ts speaks. Schemas
 * come from the vendored set (editor-schemas/) and never from the network: a URI outside it is an
 * empty schema, which accepts anything.
 */
import { BrowserMessageReader, BrowserMessageWriter, createConnection } from "vscode-languageserver/browser";
import { TelemetryImpl } from "yaml-language-server/out/src/languageserver/telemetry.js";
import { YAMLServerInit } from "yaml-language-server/out/src/yamlServerInit.js";
import { SettingsState } from "yaml-language-server/out/src/yamlSettings.js";

import { loadEditorSchema } from "@/projects/_utils/project-editor-schema-loaders.ts";
import { editorSchemaByUri } from "@/projects/_utils/project-editor-schemas.ts";

// The server reads process.env for its version; a worker has no `process`.
if (typeof globalThis.process === "undefined") Object.assign(globalThis, { process: { env: {} } });

const connection = createConnection(
  new BrowserMessageReader(globalThis as unknown as Worker),
  new BrowserMessageWriter(globalThis as unknown as Worker)
);

async function requestSchema(uri: string): Promise<string> {
  const schema = editorSchemaByUri(uri.split("#")[0] ?? uri);
  if (schema === undefined) return "{}";
  return JSON.stringify(await loadEditorSchema(schema.id));
}

const workspaceContext = {
  resolveRelativePath: (relativePath: string, resource: string) => new URL(relativePath, resource).toString()
};

new YAMLServerInit(
  connection,
  new SettingsState(),
  workspaceContext,
  requestSchema,
  new TelemetryImpl(connection)
).start();
