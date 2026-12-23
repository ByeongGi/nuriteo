/**
 * Prettier formatting and ESLint diagnostics for the Studio's Monaco editors. Both run in workers
 * that load on first use; this module connects them to Monaco: Prettier as the document formatter
 * (the format button, Shift+Alt+F and format-on-save all go through it) and ESLint as markers
 * (owner `eslint`, which the problems panel lists with the language service's) and code actions.
 */
import * as monaco from "monaco-editor";

import { resolveEslintSetup } from "@/projects/_utils/project-eslint-config.ts";
import {
  disableNextLineEdit,
  eslintMarker,
  fixEdit,
  MARKER_SEVERITY_ERROR,
  nonOverlappingFixes
} from "@/projects/_utils/project-eslint-markers.ts";
import type { EslintFix, EslintLintMessage, EslintMarkerData } from "@/projects/_utils/project-eslint-markers.ts";
import type { EslintWorkerReply, EslintWorkerRequest } from "@/projects/_utils/project-eslint-protocol.ts";
import type { ReadProjectText, ToolingCopy } from "@/projects/_utils/project-prettier-config.ts";
import { formatMessage } from "#src/i18n/format.ts";
import { ko } from "#src/i18n/messages/ko.ts";

type CodeEditor = monaco.editor.ICodeEditor;

interface ModelContext {
  readonly path: string;
  readonly projectKey: string;
}

const PRETTIER_OWNER = "prettier";
const ESLINT_OWNER = "eslint";
const LINT_DELAY_MS = 400;
/**
 * Languages the Prettier formatter replaces Monaco's own formatters for. Vue, Svelte and Astro are
 * their own editor languages; Prettier picks the parser by path and skips those it has no plugin for.
 */
const PRETTIER_LANGUAGES = [
  "astro",
  "css",
  "graphql",
  "html",
  "javascript",
  "json",
  "less",
  "markdown",
  "scss",
  "svelte",
  "typescript",
  "vue",
  "yaml"
] as const;
const LINT_LANGUAGES = ["javascript", "typescript"] as const;

const projectReaders = new Map<string, ReadProjectText>();
const modelContexts = new Map<string, ModelContext>();
/** The last lint of each model, for its code actions; valid while the model is at `versionId`. */
const lintResults = new Map<
  string,
  { readonly messages: readonly EslintLintMessage[]; readonly text: string; readonly versionId: number }
>();
let installed = false;
/** Set while formatting runs for a save, which reports nothing when a file is skipped. */
let quietFormatting = false;

/** Gives the formatter and linter the project's files; `readText` answers undefined for a missing file. */
/** Text for formatter and lint messages; the editor sets it to the viewer's language. */
let toolingCopy: ToolingCopy = ko.embed.tooling;

export function setProjectToolingCopy(copy: ToolingCopy): void {
  toolingCopy = copy;
}

export function setProjectToolingReader(projectKey: string, readText: ReadProjectText | undefined): void {
  if (readText === undefined) projectReaders.delete(projectKey);
  else projectReaders.set(projectKey, readText);
}

export function trackToolingModel(model: monaco.editor.ITextModel, projectKey: string, path: string): void {
  modelContexts.set(model.uri.toString(), { path, projectKey });
}

function contextOf(
  model: monaco.editor.ITextModel
): (ModelContext & { readonly readText: ReadProjectText }) | undefined {
  const context = modelContexts.get(model.uri.toString());
  const readText = context === undefined ? undefined : projectReaders.get(context.projectKey);
  return context === undefined || readText === undefined ? undefined : { ...context, readText };
}

/** Registers the Prettier formatter and the ESLint code actions; once per page. */
export function installProjectEditorTooling(): void {
  if (installed) return;
  installed = true;
  // Monaco's CSS, HTML and JSON formatters would otherwise compete with Prettier's; its TypeScript
  // one is a range formatter, which a document formatter already outranks.
  for (const defaults of [
    monaco.css.cssDefaults,
    monaco.css.scssDefaults,
    monaco.css.lessDefaults,
    monaco.html.htmlDefaults,
    monaco.json.jsonDefaults
  ]) {
    defaults.setModeConfiguration({ ...defaults.modeConfiguration, documentFormattingEdits: false });
  }
  monaco.languages.registerDocumentFormattingEditProvider([...PRETTIER_LANGUAGES], {
    displayName: "Prettier",
    provideDocumentFormattingEdits: (model) => formatModel(model)
  });
  monaco.languages.registerCodeActionProvider(
    [...LINT_LANGUAGES],
    {
      provideCodeActions: (model, _range, context) => ({
        actions: eslintCodeActions(model, context.markers),
        dispose: () => undefined
      })
    },
    { providedCodeActionKinds: ["quickfix", "source.fixAll.eslint"] }
  );
}

async function formatModel(model: monaco.editor.ITextModel): Promise<monaco.languages.TextEdit[]> {
  const context = contextOf(model);
  if (context === undefined) return [];
  const quiet = quietFormatting;
  const versionId = model.getVersionId();
  monaco.editor.setModelMarkers(model, PRETTIER_OWNER, []);
  const { formatWithPrettier } = await import("@/projects/_utils/project-prettier.ts");
  const result = await formatWithPrettier({
    path: context.path,
    projectKey: context.projectKey,
    readText: context.readText,
    text: model.getValue(),
    copy: toolingCopy
  });
  if (model.isDisposed() || model.getVersionId() !== versionId) return [];
  if (result.kind === "formatted")
    return result.text === model.getValue() ? [] : [{ range: model.getFullModelRange(), text: result.text }];
  if (result.kind === "skipped") {
    if (!quiet) showEditorMessage(model, result.message);
    return [];
  }
  const line = Math.min(Math.max(result.line ?? 1, 1), model.getLineCount());
  const column = Math.max(result.column ?? 1, 1);
  monaco.editor.setModelMarkers(model, PRETTIER_OWNER, [
    {
      endColumn: model.getLineMaxColumn(line),
      endLineNumber: line,
      message: result.message,
      severity: monaco.MarkerSeverity.Error,
      source: "prettier",
      startColumn: Math.min(column, model.getLineMaxColumn(line)),
      startLineNumber: line
    }
  ]);
  const clear = model.onDidChangeContent(() => {
    clear.dispose();
    monaco.editor.setModelMarkers(model, PRETTIER_OWNER, []);
  });
  showEditorMessage(model, result.message, { column, lineNumber: line });
  return [];
}

function showEditorMessage(model: monaco.editor.ITextModel, message: string, position?: monaco.IPosition): void {
  const editor =
    monaco.editor.getEditors().find((candidate) => candidate.getModel() === model && candidate.hasTextFocus()) ??
    monaco.editor.getEditors().find((candidate) => candidate.getModel() === model);
  const at = position ?? editor?.getPosition();
  if (editor === undefined || at === null || at === undefined) return;
  editor
    .getContribution<
      { showMessage(message: string, position: monaco.IPosition): void } & monaco.editor.IEditorContribution
    >("editor.contrib.messageController")
    ?.showMessage(message, at);
}

/** Formats the editor's file before a save; resolves once its text holds the result. */
export async function formatEditorForSave(editor: CodeEditor): Promise<void> {
  quietFormatting = true;
  try {
    await editor.getAction("editor.action.formatDocument")?.run();
  } finally {
    quietFormatting = false;
  }
}

/* ESLint */

let eslintWorker: Worker | undefined;
let nextLintId = 1;
const pendingLints = new Map<number, (reply: EslintWorkerReply) => void>();

function lintWorker(): Worker {
  if (eslintWorker !== undefined) return eslintWorker;
  eslintWorker = new Worker(new URL("./project-eslint.worker.ts", import.meta.url), { type: "module" });
  eslintWorker.addEventListener("message", (event: MessageEvent<EslintWorkerReply>) => {
    pendingLints.get(event.data.id)?.(event.data);
    pendingLints.delete(event.data.id);
  });
  eslintWorker.addEventListener("error", () => {
    for (const resolve of pendingLints.values())
      resolve({ id: 0, kind: "failed", message: toolingCopy.eslintWorkerFailed });
    pendingLints.clear();
    eslintWorker?.terminate();
    eslintWorker = undefined;
  });
  return eslintWorker;
}

function requestLint(body: Omit<EslintWorkerRequest, "id">): Promise<EslintWorkerReply> {
  const id = nextLintId++;
  return new Promise((resolve) => {
    pendingLints.set(id, resolve);
    lintWorker().postMessage({ ...body, id } satisfies EslintWorkerRequest);
  });
}

/**
 * Lints the editor's file as it changes: after a pause in typing, one run at a time, and a run
 * whose text is no longer the model's is discarded for the next one. Returns what stops it and
 * clears the markers it set.
 */
export function attachEslint(
  editor: CodeEditor,
  isEnabled: () => boolean
): { readonly dispose: () => void; readonly refresh: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let again = false;
  let disposed = false;
  const linted = new Set<monaco.editor.ITextModel>();

  const schedule = (delay = LINT_DELAY_MS) => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, delay);
  };

  const clear = (model: monaco.editor.ITextModel) => {
    lintResults.delete(model.uri.toString());
    if (!model.isDisposed()) monaco.editor.setModelMarkers(model, ESLINT_OWNER, []);
  };

  async function run(): Promise<void> {
    if (disposed) return;
    if (running) {
      again = true;
      return;
    }
    const model = editor.getModel();
    if (model === null) return;
    const context = contextOf(model);
    const setup =
      context === undefined || !isEnabled() ? undefined : resolveEslintSetup(context.path, context.readText);
    if (context === undefined || setup?.kind !== "on") {
      clear(model);
      return;
    }
    running = true;
    const versionId = model.getVersionId();
    const text = model.getValue();
    try {
      const reply = await requestLint({
        jsx: setup.jsx,
        language: setup.language,
        path: context.path,
        rules: setup.rules,
        sourceType: setup.sourceType,
        text
      });
      if (disposed || model.isDisposed() || model.getVersionId() !== versionId || !isEnabled()) return;
      if (reply.kind === "failed") {
        clear(model);
        return;
      }
      linted.add(model);
      lintResults.set(model.uri.toString(), { messages: reply.messages, text, versionId });
      monaco.editor.setModelMarkers(
        model,
        ESLINT_OWNER,
        reply.messages.map((message) => monacoMarker(eslintMarker(message, text)))
      );
    } finally {
      running = false;
      if (again) {
        again = false;
        schedule(0);
      }
    }
  }

  const contentListener = editor.onDidChangeModelContent(() => schedule());
  const modelListener = editor.onDidChangeModel(() => schedule(0));
  schedule(0);
  return {
    dispose() {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      contentListener.dispose();
      modelListener.dispose();
      for (const model of linted) {
        const shown = monaco.editor.getEditors().some((other) => other !== editor && other.getModel() === model);
        if (!shown) clear(model);
      }
    },
    refresh: () => schedule(0)
  };
}

function monacoMarker(marker: EslintMarkerData): monaco.editor.IMarkerData {
  const { code, ...rest } = marker;
  const severity =
    marker.severity === MARKER_SEVERITY_ERROR ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning;
  if (code === undefined) return { ...rest, severity };
  return {
    ...rest,
    code: code.target === undefined ? code.value : { target: monaco.Uri.parse(code.target), value: code.value },
    severity
  };
}

function eslintCodeActions(
  model: monaco.editor.ITextModel,
  markers: readonly monaco.editor.IMarkerData[]
): monaco.languages.CodeAction[] {
  const result = lintResults.get(model.uri.toString());
  if (result === undefined || result.versionId !== model.getVersionId()) return [];
  const actions: monaco.languages.CodeAction[] = [];
  const disabled = new Set<string>();
  for (const marker of markers) {
    if (marker.source !== "eslint") continue;
    const message = result.messages.find(
      (candidate) =>
        candidate.line === marker.startLineNumber &&
        candidate.column === marker.startColumn &&
        candidate.message === marker.message
    );
    if (message === undefined) continue;
    const rule = message.ruleId;
    if (message.fix !== undefined)
      actions.push(
        fixAction(
          model,
          result.text,
          formatMessage(toolingCopy.fixProblem, { rule: rule ?? "ESLint" }),
          [message.fix],
          marker,
          true
        )
      );
    for (const suggestion of message.suggestions ?? [])
      actions.push(fixAction(model, result.text, suggestion.desc, [suggestion.fix], marker, false));
    if (rule !== null && !disabled.has(`${message.line}:${rule}`)) {
      disabled.add(`${message.line}:${rule}`);
      actions.push({
        diagnostics: [marker],
        edit: { edits: [textEdit(model, disableNextLineEdit(result.text, message.line, rule))] },
        kind: "quickfix",
        title: formatMessage(toolingCopy.disableRuleOnLine, { rule })
      });
    }
  }
  const fixes = result.messages.flatMap((message) => (message.fix === undefined ? [] : [message.fix]));
  if (fixes.length > 1 && actions.length > 0) {
    actions.push({
      edit: { edits: nonOverlappingFixes(fixes).map((fix) => textEdit(model, fixEdit(result.text, fix))) },
      kind: "source.fixAll.eslint",
      title: toolingCopy.fixAll
    });
  }
  return actions;
}

function fixAction(
  model: monaco.editor.ITextModel,
  text: string,
  title: string,
  fixes: readonly EslintFix[],
  marker: monaco.editor.IMarkerData,
  isPreferred: boolean
): monaco.languages.CodeAction {
  return {
    diagnostics: [marker],
    edit: { edits: fixes.map((fix) => textEdit(model, fixEdit(text, fix))) },
    isPreferred,
    kind: "quickfix",
    title
  };
}

function textEdit(
  model: monaco.editor.ITextModel,
  edit: ReturnType<typeof fixEdit>
): monaco.languages.IWorkspaceTextEdit {
  return { resource: model.uri, textEdit: edit, versionId: model.getVersionId() };
}
