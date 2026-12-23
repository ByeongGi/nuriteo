/**
 * A minimal LSP client for Monaco: it starts a language server that runs in a Web Worker,
 * keeps the server's copy of every model in `languageIds` in step (didOpen, incremental
 * didChange, didClose), answers the server's requests for settings, and turns the server's
 * capabilities into Monaco providers: completion, hover, document symbols, formatting and
 * published diagnostics. That is what the Studio's worker-hosted servers use; anything else
 * a server offers is left unused rather than half-wired. See docs/design/editor-language-services.md.
 */
import type * as Monaco from "monaco-editor";
import type {
  CompletionItem,
  CompletionList,
  Diagnostic,
  DocumentSymbol,
  Hover,
  InitializeResult,
  ServerCapabilities,
  SymbolInformation,
  TextEdit
} from "vscode-languageserver-protocol";

import { createLspConnection } from "@/projects/_utils/project-lsp-connection.ts";
import type { LspConnection, LspMessageEndpoint } from "@/projects/_utils/project-lsp-connection.ts";
import {
  toLspPosition,
  toLspRange,
  toMonacoCompletionList,
  toMonacoDocumentSymbols,
  toMonacoHover,
  toMonacoMarker,
  toMonacoTextEdit
} from "@/projects/_utils/project-lsp-convert.ts";
import type { LspMonacoEnums } from "@/projects/_utils/project-lsp-convert.ts";

/** The slice of the `monaco-editor` namespace the client uses, so tests can hand it a fake. */
export interface LspMonacoApi {
  readonly editor: Pick<typeof Monaco.editor, "getModels" | "onDidCreateModel" | "setModelMarkers">;
  readonly languages: Pick<
    typeof Monaco.languages,
    | "registerCompletionItemProvider"
    | "registerDocumentFormattingEditProvider"
    | "registerDocumentSymbolProvider"
    | "registerHoverProvider"
  > &
    Pick<LspMonacoEnums, "CompletionItemInsertTextRule" | "CompletionItemKind" | "CompletionItemTag" | "SymbolKind">;
  readonly MarkerSeverity: LspMonacoEnums["MarkerSeverity"];
}

export interface LanguageClientOptions {
  /** Models whose language is one of these are opened on the server. */
  readonly languageIds: readonly string[];
  /** The marker owner for the server's diagnostics. */
  readonly markerOwner: string;
  readonly endpoint: LspMessageEndpoint;
  /** Answers `workspace/configuration` for one section (`undefined`: the whole configuration). */
  readonly configuration?: ((section: string | undefined) => unknown) | undefined;
  readonly initializationOptions?: unknown;
  /** Registers the server's document formatter. Off where another formatter (Prettier) owns the language. */
  readonly formatting?: boolean | undefined;
}

export interface LanguageClient {
  readonly connection: LspConnection;
  /** Settles after `initialize`/`initialized`, when the providers are registered. */
  readonly ready: Promise<void>;
  /** Re-sends the configuration (`workspace/didChangeConfiguration`) after it changed. */
  configurationChanged(): void;
  dispose(): void;
}

const CLIENT_CAPABILITIES = {
  textDocument: {
    completion: {
      completionItem: {
        deprecatedSupport: true,
        documentationFormat: ["markdown", "plaintext"],
        insertReplaceSupport: true,
        snippetSupport: true,
        tagSupport: { valueSet: [1] }
      },
      contextSupport: true
    },
    documentSymbol: { hierarchicalDocumentSymbolSupport: true },
    formatting: { dynamicRegistration: false },
    hover: { contentFormat: ["markdown", "plaintext"] },
    publishDiagnostics: { relatedInformation: false, tagSupport: { valueSet: [1, 2] } },
    synchronization: { didSave: false, dynamicRegistration: false, willSave: false, willSaveWaitUntil: false }
  },
  workspace: { configuration: true, didChangeConfiguration: { dynamicRegistration: false }, workspaceFolders: false }
} as const;

export function startLanguageClient(monaco: LspMonacoApi, options: LanguageClientOptions): LanguageClient {
  const connection = createLspConnection(options.endpoint);
  const enums: LspMonacoEnums = { ...monaco.languages, MarkerSeverity: monaco.MarkerSeverity };
  const disposables: Monaco.IDisposable[] = [];
  const openModels = new Map<
    string,
    { readonly model: Monaco.editor.ITextModel; readonly listeners: Monaco.IDisposable[] }
  >();
  let disposed = false;

  connection.onRequest("workspace/configuration", (params) => {
    const items = isRecord(params) && Array.isArray(params.items) ? params.items : [];
    return items.map(
      (item: unknown) =>
        options.configuration?.(isRecord(item) && typeof item.section === "string" ? item.section : undefined) ?? null
    );
  });
  for (const method of [
    "client/registerCapability",
    "client/unregisterCapability",
    "window/workDoneProgress/create",
    "workspace/workspaceFolders"
  ]) {
    connection.onRequest(method, () => null);
  }
  connection.onNotification("textDocument/publishDiagnostics", (params) => {
    const report = params as { readonly diagnostics: readonly Diagnostic[]; readonly uri: string };
    const open = openModels.get(report.uri);
    if (open === undefined || open.model.isDisposed()) return;
    monaco.editor.setModelMarkers(
      open.model,
      options.markerOwner,
      report.diagnostics.map((diagnostic) => toMonacoMarker(diagnostic, enums))
    );
  });

  const ready = (async () => {
    const result = await connection.sendRequest<InitializeResult>("initialize", {
      capabilities: CLIENT_CAPABILITIES,
      clientInfo: { name: "nuriteo-studio" },
      initializationOptions: options.initializationOptions,
      locale: "ko",
      processId: null,
      rootUri: null,
      workspaceFolders: null
    });
    if (disposed) return;
    connection.sendNotification("initialized", {});
    registerProviders(result.capabilities);
    for (const model of monaco.editor.getModels()) track(model);
    disposables.push(monaco.editor.onDidCreateModel(track));
  })();

  function track(model: Monaco.editor.ITextModel): void {
    sync(model);
    const languageListener = model.onDidChangeLanguage(() => sync(model));
    const disposeListener = model.onWillDispose(() => {
      close(model);
      languageListener.dispose();
      disposeListener.dispose();
    });
  }

  function sync(model: Monaco.editor.ITextModel): void {
    const handled = options.languageIds.includes(model.getLanguageId());
    const uri = model.uri.toString();
    const open = openModels.get(uri);
    if (open !== undefined && open.model === model) {
      if (handled) return;
      close(model);
      return;
    }
    if (!handled) return;
    connection.sendNotification("textDocument/didOpen", {
      textDocument: { languageId: model.getLanguageId(), text: model.getValue(), uri, version: model.getVersionId() }
    });
    const changeListener = model.onDidChangeContent((event) => {
      connection.sendNotification("textDocument/didChange", {
        contentChanges: event.changes.map((change) => ({
          range: toLspRange(change.range),
          rangeLength: change.rangeLength,
          text: change.text
        })),
        textDocument: { uri, version: model.getVersionId() }
      });
    });
    openModels.set(uri, { listeners: [changeListener], model });
  }

  function close(model: Monaco.editor.ITextModel): void {
    const uri = model.uri.toString();
    const open = openModels.get(uri);
    if (open === undefined || open.model !== model) return;
    openModels.delete(uri);
    for (const listener of open.listeners) listener.dispose();
    if (!model.isDisposed()) monaco.editor.setModelMarkers(model, options.markerOwner, []);
    connection.sendNotification("textDocument/didClose", { textDocument: { uri } });
  }

  function registerProviders(capabilities: ServerCapabilities): void {
    const selector = [...options.languageIds];
    if (capabilities.completionProvider !== undefined) {
      disposables.push(
        monaco.languages.registerCompletionItemProvider(selector, {
          provideCompletionItems: async (model, position, context, token) => {
            const word = model.getWordUntilPosition(position);
            const defaultRange = {
              endColumn: word.endColumn,
              endLineNumber: position.lineNumber,
              startColumn: word.startColumn,
              startLineNumber: position.lineNumber
            };
            const result = await request<CompletionList | CompletionItem[] | null>(
              "textDocument/completion",
              {
                context:
                  context.triggerCharacter === undefined
                    ? { triggerKind: context.triggerKind + 1 }
                    : { triggerCharacter: context.triggerCharacter, triggerKind: context.triggerKind + 1 },
                position: toLspPosition(position),
                textDocument: { uri: model.uri.toString() }
              },
              token
            );
            return toMonacoCompletionList(result, defaultRange, enums);
          },
          triggerCharacters: capabilities.completionProvider.triggerCharacters ?? []
        })
      );
    }
    if (capabilities.hoverProvider) {
      disposables.push(
        monaco.languages.registerHoverProvider(selector, {
          provideHover: async (model, position, token) =>
            toMonacoHover(
              await request<Hover | null>(
                "textDocument/hover",
                { position: toLspPosition(position), textDocument: { uri: model.uri.toString() } },
                token
              )
            )
        })
      );
    }
    if (capabilities.documentSymbolProvider) {
      disposables.push(
        monaco.languages.registerDocumentSymbolProvider(selector, {
          provideDocumentSymbols: async (model, token) =>
            toMonacoDocumentSymbols(
              await request<(DocumentSymbol | SymbolInformation)[] | null>(
                "textDocument/documentSymbol",
                { textDocument: { uri: model.uri.toString() } },
                token
              ),
              enums
            )
        })
      );
    }
    if (options.formatting === true && capabilities.documentFormattingProvider) {
      disposables.push(
        monaco.languages.registerDocumentFormattingEditProvider(selector, {
          provideDocumentFormattingEdits: async (model, formatting, token) => {
            const edits = await request<TextEdit[] | null>(
              "textDocument/formatting",
              { options: formatting, textDocument: { uri: model.uri.toString() } },
              token
            );
            return (edits ?? []).map(toMonacoTextEdit);
          }
        })
      );
    }
  }

  async function request<Result>(
    method: string,
    params: unknown,
    token: Monaco.CancellationToken
  ): Promise<Result | null> {
    if (disposed) return null;
    const controller = new AbortController();
    const cancellation = token.onCancellationRequested(() => controller.abort());
    try {
      return await connection.sendRequest<Result>(method, params, controller.signal);
    } catch {
      // A cancelled or failed request leaves the feature empty instead of throwing in Monaco.
      return null;
    } finally {
      cancellation.dispose();
    }
  }

  return {
    configurationChanged() {
      if (!disposed)
        connection.sendNotification("workspace/didChangeConfiguration", {
          settings: options.configuration?.(undefined) ?? null
        });
    },
    connection,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const { model } of [...openModels.values()]) close(model);
      for (const disposable of disposables) disposable.dispose();
      connection.dispose();
    },
    ready
  };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
