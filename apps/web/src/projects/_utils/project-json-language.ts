/**
 * JSON in the editor: Monaco's JSON worker (vscode-json-languageservice) does completion, hover,
 * validation, symbols and colours; this adds the vendored schemas for well-known config files.
 * A schema is loaded the first time a file it applies to opens, then stays registered.
 */
import type * as Monaco from "monaco-editor";

import { loadEditorSchema } from "@/projects/_utils/project-editor-schema-loaders.ts";
import {
  editorSchemaForPath,
  editorSchemaWithReferences,
  projectPathFromModelUri
} from "@/projects/_utils/project-editor-schemas.ts";
import type { EditorSchema } from "@/projects/_utils/project-editor-schemas.ts";

type JsonSchemaSetting = NonNullable<Monaco.json.DiagnosticsOptions["schemas"]>[number];

let installed = false;

export function installJsonLanguage(monaco: typeof Monaco): void {
  if (installed) return;
  installed = true;
  const registered = new Map<string, Promise<JsonSchemaSetting>>();
  const settings: JsonSchemaSetting[] = [];
  const apply = () =>
    monaco.json.jsonDefaults.setDiagnosticsOptions({
      ...monaco.json.jsonDefaults.diagnosticsOptions,
      enableSchemaRequest: false,
      // `$schema` URLs in a file would need the network; the vendored schemas cover the common files.
      schemaRequest: "ignore",
      schemas: [...settings],
      validate: true
    });
  apply();

  const register = (schema: EditorSchema): Promise<JsonSchemaSetting> => {
    let pending = registered.get(schema.id);
    if (pending === undefined) {
      pending = loadEditorSchema(schema.id).then((content) => {
        const setting: JsonSchemaSetting = { fileMatch: [...schema.fileMatch], schema: content, uri: schema.uri };
        settings.push(setting);
        return setting;
      });
      registered.set(schema.id, pending);
    }
    return pending;
  };

  const consider = (model: Monaco.editor.ITextModel) => {
    if (model.getLanguageId() !== "json") return;
    const schema = editorSchemaForPath(projectPathFromModelUri(model.uri.path), "json");
    if (schema === undefined || registered.has(schema.id)) return;
    // Schemas it refers to come along, so its `$ref`s resolve without a request.
    const loads = editorSchemaWithReferences(schema).map(register);
    void Promise.all(loads).then(apply, (error: unknown) => console.warn("JSON schema failed to load", error));
  };
  for (const model of monaco.editor.getModels()) consider(model);
  monaco.editor.onDidCreateModel((model) => {
    consider(model);
    model.onDidChangeLanguage(() => consider(model));
  });
}
