import assert from "node:assert/strict";
import fs from "node:fs";

import {
  EDITOR_SCHEMAS,
  editorSchemaByUri,
  editorSchemaForPath,
  editorSchemaWithReferences,
  matchesSchemaPattern,
  projectPathFromModelUri,
  yamlSchemaAssociations
} from "../../src/projects/_utils/project-editor-schemas.ts";
import {
  DEFAULT_EDITOR_SETTINGS,
  parseEditorKeybindings,
  parseEditorSettings
} from "../../src/projects/_utils/project-editor-settings.ts";
import { editorThemeOptions, parseEditorThemePreference } from "../../src/projects/_utils/project-editor-theme.ts";
import { startLanguageClient } from "../../src/projects/_utils/project-lsp-client.ts";
import type { LspMonacoApi } from "../../src/projects/_utils/project-lsp-client.ts";
import {
  createLspConnection,
  LSP_METHOD_NOT_FOUND,
  LSP_REQUEST_CANCELLED,
  LspResponseError
} from "../../src/projects/_utils/project-lsp-connection.ts";
import type { LspMessageEndpoint } from "../../src/projects/_utils/project-lsp-connection.ts";
import {
  toLspRange,
  toMonacoCompletionList,
  toMonacoDocumentSymbols,
  toMonacoHover,
  toMonacoMarker
} from "../../src/projects/_utils/project-lsp-convert.ts";
import type { LspMonacoEnums } from "../../src/projects/_utils/project-lsp-convert.ts";
import { markdownHeadings, markdownOutline } from "../../src/projects/_utils/project-markdown-outline.ts";
import { normalizeColor, parseVsCodeTheme } from "../../src/projects/_utils/project-vscode-theme.ts";
import { yamlServerConfiguration } from "../../src/projects/_utils/project-yaml-language.ts";

// --- JSON-RPC over postMessage --------------------------------------------------------------

/** Two linked endpoints, like a page and its worker: a post on one reaches the other's listeners. */
function endpointPair(): [
  LspMessageEndpoint & { readonly sent: unknown[] },
  LspMessageEndpoint & { readonly sent: unknown[] }
] {
  const listeners = [new Set<(event: MessageEvent) => void>(), new Set<(event: MessageEvent) => void>()];
  const make = (own: number) => {
    const sent: unknown[] = [];
    return {
      addEventListener: (_type: "message", listener: (event: MessageEvent) => void) => listeners[own]?.add(listener),
      postMessage: (message: unknown) => {
        sent.push(message);
        const data = structuredClone(message);
        queueMicrotask(() => {
          for (const listener of listeners[1 - own] ?? []) listener({ data } as MessageEvent);
        });
      },
      removeEventListener: (_type: "message", listener: (event: MessageEvent) => void) =>
        listeners[own]?.delete(listener),
      sent
    };
  };
  return [make(0), make(1)];
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

{
  const [clientEnd, serverEnd] = endpointPair();
  const client = createLspConnection(clientEnd);
  const server = createLspConnection(serverEnd);
  server.onRequest("math/add", (params) => {
    const { a, b } = params as { a: number; b: number };
    return a + b;
  });
  server.onRequest("math/fail", () => {
    throw new Error("nope");
  });
  const notified: unknown[] = [];
  server.onNotification("note", (params) => notified.push(params));
  client.onRequest("workspace/configuration", () => [{ tabSize: 2 }]);

  assert.equal(await client.sendRequest("math/add", { a: 2, b: 3 }), 5);
  await assert.rejects(
    client.sendRequest("math/fail"),
    (error: unknown) => error instanceof LspResponseError && error.message === "nope"
  );
  await assert.rejects(
    client.sendRequest("math/unknown"),
    (error: unknown) => error instanceof LspResponseError && error.code === LSP_METHOD_NOT_FOUND
  );
  // Server-to-client requests reach the client's handlers.
  assert.deepEqual(await server.sendRequest("workspace/configuration", { items: [{ section: "editor" }] }), [
    { tabSize: 2 }
  ]);
  client.sendNotification("note", { hello: "world" });
  await flush();
  assert.deepEqual(notified, [{ hello: "world" }]);

  // Cancelling sends $/cancelRequest with the request's id and rejects at once.
  server.onRequest("slow", () => new Promise(() => undefined));
  const controller = new AbortController();
  const slow = client.sendRequest("slow", undefined, controller.signal);
  controller.abort();
  await assert.rejects(
    slow,
    (error: unknown) => error instanceof LspResponseError && error.code === LSP_REQUEST_CANCELLED
  );
  const slowRequest = clientEnd.sent.find((message) => (message as { method?: string }).method === "slow") as {
    id: number;
  };
  assert.deepEqual(clientEnd.sent.at(-1), {
    jsonrpc: "2.0",
    method: "$/cancelRequest",
    params: { id: slowRequest.id }
  });

  // Disposing rejects what is still waiting and stops posting.
  const pending = client.sendRequest("slow");
  client.dispose();
  await assert.rejects(
    pending,
    (error: unknown) => error instanceof LspResponseError && error.code === LSP_REQUEST_CANCELLED
  );
  const sentBefore = clientEnd.sent.length;
  client.sendNotification("note", {});
  assert.equal(clientEnd.sent.length, sentBefore);
  server.dispose();
}

// --- LSP shapes to Monaco shapes ---------------------------------------------------------------

const ENUMS: LspMonacoEnums = {
  CompletionItemInsertTextRule: { InsertAsSnippet: 4 },
  CompletionItemKind: { Class: 5, Field: 3, Keyword: 17, Module: 8, Property: 9, Snippet: 27, Text: 18, Value: 13 },
  CompletionItemTag: { Deprecated: 1 },
  MarkerSeverity: { Error: 8, Hint: 1, Info: 2, Warning: 4 },
  SymbolKind: { Array: 17, Module: 1, Object: 18, String: 14, Variable: 12 }
};
const WORD = { endColumn: 4, endLineNumber: 1, startColumn: 1, startLineNumber: 1 };

{
  const list = toMonacoCompletionList(
    {
      isIncomplete: true,
      items: [
        { kind: 10, label: "runs-on" },
        {
          documentation: { kind: "markdown", value: "**steps**" },
          insertText: "steps:\n  - $1",
          insertTextFormat: 2,
          kind: 15,
          label: "steps"
        },
        {
          kind: 12,
          label: "ubuntu-latest",
          tags: [1],
          textEdit: {
            insert: { end: { character: 10, line: 4 }, start: { character: 4, line: 4 } },
            newText: "ubuntu-latest",
            replace: { end: { character: 12, line: 4 }, start: { character: 4, line: 4 } }
          }
        },
        {
          label: "other",
          textEdit: { newText: "x", range: { end: { character: 2, line: 0 }, start: { character: 0, line: 0 } } }
        }
      ]
    },
    WORD,
    ENUMS
  );
  assert.equal(list.incomplete, true);
  const [property, snippet, value, plain] = list.suggestions;
  assert.deepEqual(property, { insertText: "runs-on", kind: 9, label: "runs-on", range: WORD });
  assert.equal(snippet?.kind, 27);
  assert.equal(snippet?.insertTextRules, 4);
  assert.deepEqual(snippet?.documentation, { value: "**steps**" });
  assert.equal(value?.kind, 13);
  assert.deepEqual(value?.tags, [1]);
  assert.deepEqual(value?.range, {
    insert: { endColumn: 11, endLineNumber: 5, startColumn: 5, startLineNumber: 5 },
    replace: { endColumn: 13, endLineNumber: 5, startColumn: 5, startLineNumber: 5 }
  });
  assert.equal(plain?.kind, 18, "a missing kind is Text");
  assert.deepEqual(plain?.range, { endColumn: 3, endLineNumber: 1, startColumn: 1, startLineNumber: 1 });
  assert.deepEqual(toMonacoCompletionList(null, WORD, ENUMS), { suggestions: [] });
  assert.equal(toMonacoCompletionList([{ label: "a" }], WORD, ENUMS).incomplete, false);
}

assert.deepEqual(
  toMonacoHover({
    contents: { kind: "markdown", value: "Runs on" },
    range: { end: { character: 7, line: 1 }, start: { character: 0, line: 1 } }
  }),
  {
    contents: [{ value: "Runs on" }],
    range: { endColumn: 8, endLineNumber: 2, startColumn: 1, startLineNumber: 2 }
  }
);
assert.deepEqual(toMonacoHover({ contents: [{ language: "yaml", value: "a: 1" }, "plain"] })?.contents, [
  { value: "```yaml\na: 1\n```" },
  { value: "plain" }
]);
assert.deepEqual(toMonacoHover({ contents: { kind: "plaintext", value: "a*b" } })?.contents, [{ value: "a\\*b" }]);
assert.equal(toMonacoHover({ contents: "" }), null);
assert.equal(toMonacoHover(null), null);

{
  const range = { end: { character: 5, line: 3 }, start: { character: 0, line: 0 } };
  const [jobs] = toMonacoDocumentSymbols(
    [
      {
        children: [{ kind: 2, name: "build", range, selectionRange: range }],
        kind: 19,
        name: "jobs",
        range,
        selectionRange: range
      }
    ],
    ENUMS
  );
  assert.equal(jobs?.kind, 18);
  assert.equal(jobs?.children?.[0]?.kind, 1);
  assert.equal(jobs?.children?.[0]?.name, "build");
  const [flat] = toMonacoDocumentSymbols(
    [{ containerName: "root", kind: 13, location: { range, uri: "file:///a.yml" }, name: "x" }],
    ENUMS
  );
  assert.equal(flat?.kind, 12);
  assert.equal(flat?.containerName, "root");
}

assert.deepEqual(
  toMonacoMarker(
    {
      code: "schema",
      message: "Property stepz is not allowed.",
      range: { end: { character: 9, line: 5 }, start: { character: 4, line: 5 } },
      severity: 2,
      source: "yaml-schema: GitHub Workflow"
    },
    ENUMS
  ),
  {
    code: "schema",
    endColumn: 10,
    endLineNumber: 6,
    message: "Property stepz is not allowed.",
    severity: 4,
    source: "yaml-schema: GitHub Workflow",
    startColumn: 5,
    startLineNumber: 6
  }
);
assert.equal(
  toMonacoMarker({ message: "x", range: { end: { character: 0, line: 0 }, start: { character: 0, line: 0 } } }, ENUMS)
    .severity,
  8,
  "no severity is an error"
);
assert.deepEqual(toLspRange({ endColumn: 3, endLineNumber: 2, startColumn: 1, startLineNumber: 1 }), {
  end: { character: 2, line: 1 },
  start: { character: 0, line: 0 }
});

// --- The Monaco client against a fake Monaco and a scripted server ------------------------------

interface FakeModel {
  readonly uri: { toString(): string };
  language: string;
  value: string;
  version: number;
  readonly contentListeners: Set<(event: { changes: unknown[] }) => void>;
  readonly languageListeners: Set<() => void>;
  readonly disposeListeners: Set<() => void>;
}

{
  const models: FakeModel[] = [];
  const createListeners = new Set<(model: FakeModel) => void>();
  const markers = new Map<string, unknown[]>();
  const providers: Record<
    string,
    { readonly selector: unknown; readonly provider: Record<string, (...args: unknown[]) => unknown> }
  > = {};
  const disposable = (onDispose: () => void = () => undefined) => ({ dispose: onDispose });
  const asModel = (model: FakeModel) => ({
    getLanguageId: () => model.language,
    getValue: () => model.value,
    getVersionId: () => model.version,
    getWordUntilPosition: () => ({ endColumn: 3, startColumn: 1, word: "ru" }),
    isDisposed: () => false,
    onDidChangeContent: (listener: (event: { changes: unknown[] }) => void) => {
      model.contentListeners.add(listener);
      return disposable(() => model.contentListeners.delete(listener));
    },
    onDidChangeLanguage: (listener: () => void) => {
      model.languageListeners.add(listener);
      return disposable(() => model.languageListeners.delete(listener));
    },
    onWillDispose: (listener: () => void) => {
      model.disposeListeners.add(listener);
      return disposable(() => model.disposeListeners.delete(listener));
    },
    uri: model.uri
  });
  const wrapped = new Map<FakeModel, ReturnType<typeof asModel>>();
  const wrap = (model: FakeModel) => {
    let value = wrapped.get(model);
    if (value === undefined) {
      value = asModel(model);
      wrapped.set(model, value);
    }
    return value;
  };
  const register = (name: string) => (selector: unknown, provider: Record<string, (...args: unknown[]) => unknown>) => {
    providers[name] = { provider, selector };
    return disposable(() => delete providers[name]);
  };
  const fakeMonaco = {
    MarkerSeverity: ENUMS.MarkerSeverity,
    editor: {
      getModels: () => models.map(wrap),
      onDidCreateModel: (listener: (model: unknown) => void) => {
        const wrappedListener = (model: FakeModel) => listener(wrap(model));
        createListeners.add(wrappedListener);
        return disposable(() => createListeners.delete(wrappedListener));
      },
      setModelMarkers: (model: { uri: { toString(): string } }, owner: string, data: unknown[]) =>
        markers.set(`${owner} ${model.uri.toString()}`, data)
    },
    languages: {
      ...ENUMS,
      registerCompletionItemProvider: register("completion"),
      registerDocumentFormattingEditProvider: register("formatting"),
      registerDocumentSymbolProvider: register("symbols"),
      registerHoverProvider: register("hover")
    }
  } as unknown as LspMonacoApi;
  const createModel = (path: string, language: string, value: string) => {
    const model: FakeModel = {
      contentListeners: new Set(),
      disposeListeners: new Set(),
      language,
      languageListeners: new Set(),
      uri: { toString: () => `file:///nuriteo/p/${path}` },
      value,
      version: 1
    };
    models.push(model);
    for (const listener of createListeners) listener(model);
    return model;
  };

  const workflow = createModel(".github/workflows/ci.yml", "yaml", "on: push\n");
  createModel("src/index.ts", "typescript", "export {};\n");

  const [clientEnd, serverEnd] = endpointPair();
  const server = createLspConnection(serverEnd);
  const opened: string[] = [];
  const changes: unknown[] = [];
  const closed: string[] = [];
  let initializeParams: unknown;
  server.onRequest("initialize", (params) => {
    initializeParams = params;
    return {
      capabilities: {
        completionProvider: { triggerCharacters: [":"] },
        documentFormattingProvider: true,
        documentSymbolProvider: true,
        hoverProvider: true
      }
    };
  });
  server.onNotification("textDocument/didOpen", (params) =>
    opened.push((params as { textDocument: { uri: string } }).textDocument.uri)
  );
  server.onNotification("textDocument/didChange", (params) => changes.push(params));
  server.onNotification("textDocument/didClose", (params) =>
    closed.push((params as { textDocument: { uri: string } }).textDocument.uri)
  );
  server.onRequest("textDocument/completion", () => [{ kind: 10, label: "runs-on" }]);

  const client = startLanguageClient(fakeMonaco, {
    configuration: (section) => (section === "yaml" ? { validate: true } : null),
    endpoint: clientEnd,
    formatting: false,
    languageIds: ["yaml"],
    markerOwner: "yaml"
  });
  await client.ready;
  await flush();
  assert.equal(
    (initializeParams as { capabilities: { workspace: { configuration: boolean } } }).capabilities.workspace
      .configuration,
    true
  );
  assert.deepEqual(opened, ["file:///nuriteo/p/.github/workflows/ci.yml"], "only models in languageIds are opened");
  assert.deepEqual(
    Object.keys(providers).toSorted(),
    ["completion", "hover", "symbols"],
    "formatting stays off when the option says so"
  );
  assert.deepEqual(providers.completion?.selector, ["yaml"]);
  assert.deepEqual(
    await server.sendRequest("workspace/configuration", { items: [{ section: "yaml" }, { section: "http" }] }),
    [{ validate: true }, null]
  );

  // A model created later, in a handled language, is opened too; edits go as incremental changes.
  const compose = createModel("compose.yaml", "yaml", "services: {}\n");
  compose.version = 2;
  for (const listener of compose.contentListeners)
    listener({
      changes: [
        { range: { endColumn: 13, endLineNumber: 1, startColumn: 11, startLineNumber: 1 }, rangeLength: 2, text: "[]" }
      ]
    });
  await flush();
  assert.equal(opened.at(-1), "file:///nuriteo/p/compose.yaml");
  assert.deepEqual(changes, [
    {
      contentChanges: [
        { range: { end: { character: 12, line: 0 }, start: { character: 10, line: 0 } }, rangeLength: 2, text: "[]" }
      ],
      textDocument: { uri: "file:///nuriteo/p/compose.yaml", version: 2 }
    }
  ]);

  // Published diagnostics become markers under the client's owner.
  server.sendNotification("textDocument/publishDiagnostics", {
    diagnostics: [
      { message: "bad", range: { end: { character: 1, line: 0 }, start: { character: 0, line: 0 } }, severity: 1 }
    ],
    uri: "file:///nuriteo/p/.github/workflows/ci.yml"
  });
  await flush();
  assert.deepEqual(markers.get("yaml file:///nuriteo/p/.github/workflows/ci.yml"), [
    { endColumn: 2, endLineNumber: 1, message: "bad", severity: 8, startColumn: 1, startLineNumber: 1 }
  ]);

  // Completion goes through the server; the trigger kind is LSP's (Monaco's + 1).
  const completion = (await providers.completion?.provider.provideCompletionItems?.(
    wrap(workflow),
    { column: 3, lineNumber: 1 },
    { triggerKind: 0 },
    { onCancellationRequested: () => disposable() }
  )) as { suggestions: { label: string }[] };
  assert.deepEqual(
    completion.suggestions.map((suggestion) => suggestion.label),
    ["runs-on"]
  );

  // A model that changes to another language is closed and its markers cleared.
  workflow.language = "plaintext";
  for (const listener of workflow.languageListeners) listener();
  await flush();
  assert.deepEqual(closed, ["file:///nuriteo/p/.github/workflows/ci.yml"]);
  assert.deepEqual(markers.get("yaml file:///nuriteo/p/.github/workflows/ci.yml"), []);

  client.dispose();
  await flush();
  assert.deepEqual(closed.at(-1), "file:///nuriteo/p/compose.yaml");
  assert.deepEqual(Object.keys(providers), []);
  server.dispose();
}

// --- Schemas ---------------------------------------------------------------------------------

assert.equal(editorSchemaForPath("package.json", "json")?.id, "package");
assert.equal(editorSchemaForPath("packages/ui/package.json", "json")?.id, "package");
assert.equal(editorSchemaForPath("src/not-package.json", "json"), undefined);
assert.equal(editorSchemaForPath("tsconfig.app.json", "json")?.id, "tsconfig");
assert.equal(editorSchemaForPath("jsconfig.json", "json")?.id, "tsconfig");
assert.equal(editorSchemaForPath(".eslintrc", "json")?.id, "eslintrc");
assert.equal(editorSchemaForPath(".eslintrc.yml", "yaml")?.id, "eslintrc");
assert.equal(editorSchemaForPath(".prettierrc", "json")?.id, "prettierrc");
assert.equal(editorSchemaForPath(".github/workflows/ci.yml", "yaml")?.id, "github-workflow");
assert.equal(
  editorSchemaForPath(".github/workflows/ci.yml", "json"),
  undefined,
  "a YAML schema does not apply to JSON"
);
assert.equal(editorSchemaForPath(".github/workflows/nested/ci.yml", "yaml"), undefined, "`*` stays within the folder");
assert.equal(editorSchemaForPath("src/workflows/ci.yml", "yaml"), undefined);
assert.equal(editorSchemaForPath(".github/dependabot.yml", "yaml")?.id, "dependabot");
assert.equal(editorSchemaForPath("actions/setup/action.yml", "yaml")?.id, "github-action");
assert.equal(editorSchemaForPath("compose.override.yaml", "yaml")?.id, "compose");
assert.equal(editorSchemaForPath("deploy/docker-compose.yml", "yaml")?.id, "compose");
assert.equal(editorSchemaForPath("pnpm-workspace.yaml", "yaml")?.id, "pnpm-workspace");
assert.equal(matchesSchemaPattern("a/b/c.json", "**/c.json"), true);
assert.equal(matchesSchemaPattern("xpackage.json", "package.json"), false);
assert.deepEqual(
  editorSchemaWithReferences(editorSchemaForPath("package.json", "json") ?? EDITOR_SCHEMAS[0]!).map(
    (schema) => schema.id
  ),
  ["package", "eslintrc", "prettierrc"]
);
assert.equal(projectPathFromModelUri("/nuriteo/local%3Aabc/.github/workflows/ci.yml"), ".github/workflows/ci.yml");
assert.equal(projectPathFromModelUri("/package.json"), "package.json");
assert.equal(editorSchemaByUri("https://json.schemastore.org/github-workflow.json")?.id, "github-workflow");
const associations = yamlSchemaAssociations();
assert.deepEqual(associations["https://json.schemastore.org/github-workflow.json"], [
  ".github/workflows/*.yml",
  ".github/workflows/*.yaml"
]);
assert.equal(
  associations["https://json.schemastore.org/package.json"],
  undefined,
  "JSON-only schemas are not offered to the YAML server"
);

// Every vendored schema is there, carries its registry URI and refers only to vendored schemas.
const vendoredUris = new Set(EDITOR_SCHEMAS.map((schema) => schema.uri));
for (const schema of EDITOR_SCHEMAS) {
  const content = JSON.parse(
    fs.readFileSync(
      new URL(`../../src/projects/_utils/editor-schemas/${schema.id}.schema.json`, import.meta.url),
      "utf8"
    )
  ) as { $id?: string };
  assert.equal(content.$id, schema.uri, `${schema.id} $id`);
  const outside = [...JSON.stringify(content).matchAll(/"\$ref":"([^"#][^"]*)"/gu)]
    .map((match) => (match[1] ?? "").split("#")[0] ?? "")
    .filter((uri) => !vendoredUris.has(uri));
  assert.deepEqual(outside, [], `${schema.id} refers to schemas that are not vendored`);
}
const loaderSource = fs.readFileSync(
  new URL("../../src/projects/_utils/project-editor-schema-loaders.ts", import.meta.url),
  "utf8"
);
for (const schema of EDITOR_SCHEMAS)
  assert.match(
    loaderSource,
    new RegExp(`import\\("@/projects/_utils/editor-schemas/${schema.id}\\.schema\\.json"\\)`, "u")
  );

// The YAML server's settings: vendored schemas only, no SchemaStore catalogue, no formatter.
const yamlSettings = yamlServerConfiguration("yaml") as {
  format: { enable: boolean };
  schemaStore: { enable: boolean };
  schemas: unknown;
};
assert.equal(yamlSettings.format.enable, false);
assert.equal(yamlSettings.schemaStore.enable, false);
assert.deepEqual(yamlSettings.schemas, associations);
assert.equal(yamlServerConfiguration("unknown"), null);

// --- Markdown outline ------------------------------------------------------------------------

const markdown =
  "---\ntitle: x\n# not a heading\n---\n# Guide\nintro\n## Install\n```sh\n# comment\n```\nSetup\n-----\n### Deep ###\n# Next\n";
assert.deepEqual(
  markdownHeadings(markdown).map((heading) => [heading.level, heading.text, heading.line]),
  [
    [1, "Guide", 5],
    [2, "Install", 7],
    [2, "Setup", 11],
    [3, "Deep", 13],
    [1, "Next", 14]
  ]
);
const outline = markdownOutline(markdown);
assert.deepEqual(
  outline.map((section) => [section.text, section.line, section.endLine]),
  [
    ["Guide", 5, 13],
    ["Next", 14, 15]
  ]
);
assert.deepEqual(
  outline[0]?.children.map((section) => [section.text, section.endLine, section.children.length]),
  [
    ["Install", 10, 0],
    ["Setup", 13, 1]
  ]
);

// --- VS Code theme import --------------------------------------------------------------------

{
  const result = parseVsCodeTheme(`{
    // A theme with comments and a trailing comma
    "name": "Night Owl Lite",
    "type": "light",
    "colors": { "editor.background": "#fbfbfb", "editor.foreground": "#403f53", "focusBorder": "#93A1A1AA", "bad": "red" },
    "tokenColors": [
      { "settings": { "foreground": "#403f53" } },
      { "scope": "comment", "settings": { "foreground": "#989fb1", "fontStyle": "italic" } },
      { "scope": ["keyword", "storage.type"], "settings": { "foreground": "#994cc3" } },
      { "scope": "keyword.control", "settings": { "foreground": "#994CC3" } },
      { "scope": "keyword.operator", "settings": { "foreground": "#0c969b" } },
      { "scope": "string.quoted, source.ts string", "settings": { "foreground": "#4876d6" } },
      { "scope": "entity.name.tag", "settings": { "foreground": "#f3f" } },
    ],
  }`);
  assert.ok(result.ok);
  assert.equal(result.theme.name, "Night Owl Lite");
  assert.equal(result.theme.data.base, "vs");
  assert.deepEqual(result.theme.data.colors, {
    "editor.background": "#FBFBFB",
    "editor.foreground": "#403F53",
    focusBorder: "#93A1A1AA"
  });
  const rules = Object.fromEntries(result.theme.data.rules.map((rule) => [rule.token, rule]));
  assert.deepEqual(rules[""], { foreground: "403F53", token: "" });
  assert.deepEqual(rules.comment, { fontStyle: "italic", foreground: "989FB1", token: "comment" });
  assert.equal(rules.keyword?.foreground, "994CC3");
  assert.equal(rules.operator?.foreground, "0C969B");
  assert.equal(rules.string?.foreground, "4876D6");
  assert.equal(rules.tag?.foreground, "FF33FF");
  assert.equal(rules.number, undefined, "no colour for a class the theme does not cover");
}
{
  const dark = parseVsCodeTheme(`{"colors": {"editor.background": "#1e1e1e"}}`, "My Theme");
  assert.ok(dark.ok);
  assert.equal(dark.theme.data.base, "vs-dark", "the base follows the background when the type is missing");
  assert.equal(dark.theme.name, "My Theme");
}
assert.deepEqual(parseVsCodeTheme("not json"), { message: "JSON으로 읽을 수 없는 파일입니다.", ok: false });
assert.equal(parseVsCodeTheme(`{"name": "icons"}`).ok, false);
assert.equal(normalizeColor("#abc"), "#AABBCC");
assert.equal(normalizeColor("rgb(0,0,0)"), undefined);
assert.equal(parseEditorThemePreference("custom"), "custom");
assert.deepEqual(editorThemeOptions(undefined, "Night Owl").at(-1), { label: "Night Owl", value: "custom" });
assert.equal(
  editorThemeOptions().some((option) => option.value === "custom"),
  false
);

// --- Key bindings setting --------------------------------------------------------------------

assert.equal(DEFAULT_EDITOR_SETTINGS.keybindings, "default");
assert.equal(parseEditorKeybindings("vim"), "vim");
assert.equal(parseEditorKeybindings("emacs"), "emacs");
assert.equal(parseEditorKeybindings("sublime"), "default");
assert.equal(parseEditorSettings(JSON.stringify({ keybindings: "vim" })).keybindings, "vim");

console.log("studio editor language services ok");
