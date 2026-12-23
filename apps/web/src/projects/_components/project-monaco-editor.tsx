"use client";

import Editor, { loader } from "@monaco-editor/react";
import type { OnMount } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import "../../../node_modules/monaco-editor/esm/vs/language/css/monaco.contribution.js";
import "../../../node_modules/monaco-editor/esm/vs/language/html/monaco.contribution.js";
import "../../../node_modules/monaco-editor/esm/vs/language/json/monaco.contribution.js";
import "../../../node_modules/monaco-editor/esm/vs/language/typescript/monaco.contribution.js";
import "../../../node_modules/monaco-editor/esm/vs/languages/definitions/graphql/register.js";
import "../../../node_modules/monaco-editor/esm/vs/languages/definitions/ini/register.js";
import "../../../node_modules/monaco-editor/esm/vs/languages/definitions/markdown/register.js";
import "../../../node_modules/monaco-editor/esm/vs/languages/definitions/mdx/register.js";
import "../../../node_modules/monaco-editor/esm/vs/languages/definitions/xml/register.js";
import "../../../node_modules/monaco-editor/esm/vs/languages/definitions/yaml/register.js";
import { useEffect, useMemo, useRef, useState } from "react";

import { installComponentLanguages } from "@/projects/_utils/project-component-languages.ts";
import { attachEditorKeybindings } from "@/projects/_utils/project-editor-keybindings.ts";
import { editorLanguageForPath } from "@/projects/_utils/project-editor-language.ts";
import { DEFAULT_EDITOR_SETTINGS } from "@/projects/_utils/project-editor-settings.ts";
import type { EditorSettings } from "@/projects/_utils/project-editor-settings.ts";
import {
  attachEslint,
  formatEditorForSave,
  installProjectEditorTooling,
  setProjectToolingCopy,
  setProjectToolingReader,
  trackToolingModel
} from "@/projects/_utils/project-editor-tooling.ts";
import { EDITOR_THEME_CHANGE_EVENT, parseEditorThemePreference } from "@/projects/_utils/project-editor-theme.ts";
import type { EditorThemePreference } from "@/projects/_utils/project-editor-theme.ts";
import { installJsonLanguage } from "@/projects/_utils/project-json-language.ts";
import { registerMarkdownOutline } from "@/projects/_utils/project-markdown-outline.ts";
import {
  defineImportedMonacoTheme,
  defineProjectMonacoThemes,
  resolveProjectMonacoTheme
} from "@/projects/_utils/project-monaco-theme.ts";
import {
  configureMonacoTypeScript,
  disposeProjectMonacoWorkspace,
  monacoModelPath,
  syncProjectMonacoWorkspace
} from "@/projects/_utils/project-monaco-workspace.ts";
import { installYamlLanguage } from "@/projects/_utils/project-yaml-language.ts";
import { textReplacement } from "@/projects/_utils/text-replacement.ts";
import type { RuntimeWorkspaceFile } from "#src/runtime/runtime-adapter.ts";
import type { StudioLayout } from "@/projects/studio/_utils/studio-layout.ts";

loader.config({ monaco });
configureMonacoTypeScript();
defineProjectMonacoThemes(monaco);
installProjectEditorTooling();
// Language services beyond Monaco's own; each loads its grammar, schemas or worker on first use.
// See docs/design/editor-language-services.md.
installComponentLanguages(monaco);
installJsonLanguage(monaco);
installYamlLanguage(monaco);
registerMarkdownOutline(monaco);

const COMPACT_EDITOR_WIDTH = 520;
const EDITOR_LINE_HEIGHT = 22;
const EDITOR_PADDING = {
  bottom: 12,
  top: 12
} as const;
const EDITOR_TAB_SIZE = 2;
/** The Vim/Emacs status line under the editor. */
const KEYBINDING_STATUS_HEIGHT = 24;
const MIN_LINE_NUMBER_CHARACTERS = 3;
const MINIMAP_MAX_COLUMN = 80;
const STICKY_SCROLL_MAX_LINES = 5;
/** Scrollbars a finger can grab. */
const TOUCH_SCROLLBAR_SIZE = 14;
const PHONE_LINE_NUMBER_CHARACTERS = 2;

if (typeof globalThis.Worker !== "undefined") {
  globalThis.MonacoEnvironment = {
    getWorker(_moduleId: string, label: string) {
      if (label === "json") {
        return new Worker(
          new URL("../../../node_modules/monaco-editor/esm/vs/language/json/json.worker.js", import.meta.url),
          { type: "module" }
        );
      }
      if (label === "css" || label === "scss" || label === "less") {
        return new Worker(
          new URL("../../../node_modules/monaco-editor/esm/vs/language/css/css.worker.js", import.meta.url),
          { type: "module" }
        );
      }
      if (
        label === "html" ||
        label === "handlebars" ||
        label === "razor" ||
        label === "vue" ||
        label === "svelte" ||
        label === "astro"
      ) {
        return new Worker(
          new URL("../../../node_modules/monaco-editor/esm/vs/language/html/html.worker.js", import.meta.url),
          { type: "module" }
        );
      }
      if (label === "typescript" || label === "javascript") {
        return new Worker(
          new URL("../../../node_modules/monaco-editor/esm/vs/language/typescript/ts.worker.js", import.meta.url),
          { type: "module" }
        );
      }
      return new Worker(
        new URL("../../../node_modules/monaco-editor/esm/vs/editor/editor.worker.js", import.meta.url),
        { type: "module" }
      );
    }
  };
}

/** Shares the editor's file with collaborators (studio-collaboration-client.ts). */
export interface EditorCollaboration {
  bindEditor(path: string, editor: Parameters<OnMount>[0]): () => void;
}

const INLINE_COMPLETION_DELAY_MS = 400;
const INLINE_PREFIX_CHARACTERS = 6_000;
const INLINE_SUFFIX_CHARACTERS = 2_000;

export interface InlineCompletionRequest {
  readonly language: string;
  readonly path: string;
  readonly prefix: string;
  readonly signal: AbortSignal;
  readonly suffix: string;
}

/** Returns text to insert at the cursor, or an empty string for none. */
export type InlineCompletionSource = (request: InlineCompletionRequest) => Promise<string>;

export interface EditorSelectionRange {
  readonly endLine: number;
  readonly startLine: number;
  readonly text: string;
}

interface Props {
  readonly inlineCompletion?: InlineCompletionSource | undefined;
  readonly onSelectionChange?: ((selection: EditorSelectionRange | undefined) => void) | undefined;
  readonly collaboration?: EditorCollaboration | undefined;
  readonly editorSettings?: EditorSettings | undefined;
  readonly formatRequestId?: number | undefined;
  /** Tunes the editor for touch on `tablet` and `phone`. */
  readonly layout?: StudioLayout | undefined;
  readonly path: string;
  readonly priorityPaths?: readonly string[] | undefined;
  readonly projectKey: string;
  readonly readOnly: boolean;
  readonly readWorkspaceText?: ((path: string) => string) | undefined;
  readonly revealPosition?: EditorPositionRequest | undefined;
  /** Receives what formats this editor's file before a save while format-on-save is on. */
  readonly saveFormatterRef?: { current: (() => Promise<void>) | undefined } | undefined;
  readonly themePreference: EditorThemePreference;
  readonly value: string;
  readonly workspaceFiles?: readonly RuntimeWorkspaceFile[] | undefined;
  readonly onChange: (value: string) => void;
  readonly onDiagnosticsChange?: (diagnostics: readonly EditorDiagnostic[]) => void;
}

export interface EditorDiagnostic {
  /** The rule or error code, e.g. ESLint's `no-unused-vars`. */
  readonly code?: string | undefined;
  readonly column: number;
  readonly line: number;
  readonly message: string;
  readonly severity: number;
  /** What reported it, e.g. `eslint`, `prettier` or `ts`. */
  readonly source?: string | undefined;
}

export interface EditorPositionRequest {
  readonly column: number;
  readonly line: number;
  readonly requestId: number;
}

export function ProjectMonacoEditor({
  collaboration,
  editorSettings = DEFAULT_EDITOR_SETTINGS,
  formatRequestId,
  inlineCompletion,
  layout = "desktop",
  onChange,
  onSelectionChange,
  onDiagnosticsChange,
  path,
  priorityPaths = [],
  projectKey,
  readOnly,
  readWorkspaceText,
  revealPosition,
  saveFormatterRef,
  themePreference,
  value,
  workspaceFiles
}: Props) {
  const editorText = useMessages().projectPanels.editor;
  const toolingCopy = useMessages().embed.tooling;
  const featureText = useMessages().studioFeatures.editor;
  useEffect(() => setProjectToolingCopy(toolingCopy), [toolingCopy]);
  const editorRef = useRef<Parameters<OnMount>[0] | null>(null);
  const mountedMonacoRef = useRef<Parameters<OnMount>[1] | null>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const latestValueRef = useRef(value);
  const unacknowledgedValuesRef = useRef<string[]>([]);
  const appliesExternalValueRef = useRef(false);
  const synchronizesWorkspace = workspaceFiles !== undefined;
  const [isCompact, setIsCompact] = useState(false);
  const [mountedEditor, setMountedEditor] = useState<Parameters<OnMount>[0] | null>(null);
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;
  const inlineCompletionRef = useRef(inlineCompletion);
  inlineCompletionRef.current = inlineCompletion;
  const pathRef = useRef(path);
  pathRef.current = path;
  const hasInlineCompletion = inlineCompletion !== undefined;

  useEffect(() => {
    if (!mountedEditor) return;
    const subscription = mountedEditor.onDidChangeCursorSelection((event) => {
      const model = mountedEditor.getModel();
      const selection = event.selection;
      if (!model || selection.isEmpty()) {
        onSelectionChangeRef.current?.(undefined);
        return;
      }
      onSelectionChangeRef.current?.({
        endLine: selection.endLineNumber,
        startLine: selection.startLineNumber,
        text: model.getValueInRange(selection)
      });
    });
    return () => subscription.dispose();
  }, [mountedEditor]);

  useEffect(() => {
    if (!mountedEditor || !hasInlineCompletion) return;
    const provider = monaco.languages.registerInlineCompletionsProvider(
      { pattern: "**" },
      {
        async provideInlineCompletions(model, position, _context, token) {
          const source = inlineCompletionRef.current;
          if (!source || model !== mountedEditor.getModel()) return { items: [] };
          const controller = new AbortController();
          const cancellation = token.onCancellationRequested(() => controller.abort());
          try {
            await new Promise((resolve) => setTimeout(resolve, INLINE_COMPLETION_DELAY_MS));
            if (token.isCancellationRequested) return { items: [] };
            const offset = model.getOffsetAt(position);
            const value = model.getValue();
            const text = await source({
              language: model.getLanguageId(),
              path: pathRef.current,
              prefix: value.slice(Math.max(0, offset - INLINE_PREFIX_CHARACTERS), offset),
              signal: controller.signal,
              suffix: value.slice(offset, offset + INLINE_SUFFIX_CHARACTERS)
            });
            if (token.isCancellationRequested || text.length === 0) return { items: [] };
            return {
              items: [
                {
                  insertText: text,
                  range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column)
                }
              ]
            };
          } catch {
            return { items: [] };
          } finally {
            cancellation.dispose();
          }
        },
        disposeInlineCompletions() {
          // Items hold no resources.
        }
      }
    );
    return () => provider.dispose();
  }, [hasInlineCompletion, mountedEditor]);
  const [theme, setTheme] = useState(() => resolveProjectMonacoTheme(themePreference));
  const lintEnabledRef = useRef(editorSettings.lint);
  lintEnabledRef.current = editorSettings.lint;
  const workspacePaths = useMemo(
    () => (workspaceFiles === undefined ? undefined : new Set(workspaceFiles.map((file) => file.path))),
    [workspaceFiles]
  );
  const keybindingStatusRef = useRef<HTMLDivElement>(null);
  const keybindings = editorSettings.keybindings;

  useEffect(() => {
    const media = globalThis.matchMedia("(prefers-color-scheme: dark)");
    const updateTheme = () => setTheme(resolveProjectMonacoTheme(themePreference));
    const observer = new MutationObserver(updateTheme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme-mode"] });
    media.addEventListener("change", updateTheme);
    return () => {
      observer.disconnect();
      media.removeEventListener("change", updateTheme);
    };
  }, [themePreference]);

  useEffect(() => {
    mountedMonacoRef.current?.editor.setTheme(theme);
  }, [theme]);

  useEffect(() => {
    const applySelectedTheme = (event: Event) => {
      const requested = event instanceof CustomEvent && typeof event.detail === "string" ? event.detail : undefined;
      const preference = event instanceof CustomEvent ? parseEditorThemePreference(requested) : themePreference;
      if (preference === "custom") defineImportedMonacoTheme(monaco);
      const selectedTheme = resolveProjectMonacoTheme(preference);
      setTheme(selectedTheme);
      mountedMonacoRef.current?.editor.setTheme(selectedTheme);
    };
    globalThis.addEventListener(EDITOR_THEME_CHANGE_EVENT, applySelectedTheme);
    return () => globalThis.removeEventListener(EDITOR_THEME_CHANGE_EVENT, applySelectedTheme);
  }, [themePreference]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const updateLayout = () => setIsCompact(host.clientWidth < COMPACT_EDITOR_WIDTH);
    const observer = new ResizeObserver(updateLayout);
    observer.observe(host);
    updateLayout();
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!revealPosition || !editorRef.current) return;
    const position = { column: revealPosition.column, lineNumber: revealPosition.line };
    editorRef.current.setPosition(position);
    editorRef.current.revealPositionInCenter(position);
    editorRef.current.focus();
  }, [revealPosition]);

  useEffect(() => {
    if (formatRequestId === undefined || !editorRef.current) return;
    void editorRef.current.getAction("editor.action.formatDocument")?.run();
    editorRef.current.focus();
  }, [formatRequestId]);

  useEffect(() => {
    if (workspaceFiles === undefined || readWorkspaceText === undefined) return;
    syncProjectMonacoWorkspace({
      files: workspaceFiles,
      priorityPaths,
      projectKey,
      readText: readWorkspaceText
    });
  }, [priorityPaths, projectKey, readWorkspaceText, workspaceFiles]);

  useEffect(
    () => () => {
      if (synchronizesWorkspace) disposeProjectMonacoWorkspace(projectKey);
    },
    [projectKey, synchronizesWorkspace]
  );

  // The editor that holds the workspace's file list tells Prettier and ESLint which files exist.
  useEffect(() => {
    if (workspacePaths === undefined || readWorkspaceText === undefined) return;
    setProjectToolingReader(projectKey, (filePath) =>
      workspacePaths.has(filePath) ? readWorkspaceText(filePath) : undefined
    );
  }, [projectKey, readWorkspaceText, workspacePaths]);

  useEffect(
    () => () => {
      if (synchronizesWorkspace) setProjectToolingReader(projectKey, undefined);
    },
    [projectKey, synchronizesWorkspace]
  );

  useEffect(() => {
    const model = mountedEditor?.getModel();
    if (model) trackToolingModel(model, projectKey, path);
  }, [mountedEditor, path, projectKey]);

  // Markers are announced only when they change, and a file's may be older than its opening: the
  // JSON, CSS and HTML services check every model, open or not.
  const onDiagnosticsChangeRef = useRef(onDiagnosticsChange);
  onDiagnosticsChangeRef.current = onDiagnosticsChange;
  useEffect(() => {
    const model = mountedEditor?.getModel();
    if (model)
      onDiagnosticsChangeRef.current?.(editorDiagnostics(monaco.editor.getModelMarkers({ resource: model.uri })));
  }, [mountedEditor, path, projectKey]);

  const eslintRef = useRef<ReturnType<typeof attachEslint> | null>(null);
  useEffect(() => {
    if (mountedEditor === null) return;
    const eslint = attachEslint(mountedEditor, () => lintEnabledRef.current);
    eslintRef.current = eslint;
    return () => {
      eslintRef.current = null;
      eslint.dispose();
    };
  }, [mountedEditor]);

  useEffect(() => {
    eslintRef.current?.refresh();
  }, [editorSettings.lint, workspacePaths]);

  useEffect(() => {
    if (saveFormatterRef === undefined) return;
    const formatsOnSave = editorSettings.formatOnSave && !readOnly && mountedEditor !== null;
    const formatter = formatsOnSave ? () => formatEditorForSave(mountedEditor) : undefined;
    saveFormatterRef.current = formatter;
    return () => {
      if (saveFormatterRef.current === formatter) saveFormatterRef.current = undefined;
    };
  }, [editorSettings.formatOnSave, mountedEditor, readOnly, saveFormatterRef]);

  // Bound after the model for `path` is in place; a path change rebinds to the new model.
  useEffect(() => {
    if (!collaboration || !mountedEditor) return;
    return collaboration.bindEditor(path, mountedEditor);
  }, [collaboration, mountedEditor, path, projectKey]);

  useEffect(() => {
    const statusNode = keybindingStatusRef.current;
    if (mountedEditor === null || statusNode === null || keybindings === "default") return;
    let attached: { dispose(): void } | undefined;
    let cancelled = false;
    void attachEditorKeybindings(mountedEditor, keybindings, statusNode).then((binding) => {
      if (cancelled) binding.dispose();
      else attached = binding;
    });
    return () => {
      cancelled = true;
      attached?.dispose();
    };
  }, [keybindings, mountedEditor]);

  useEffect(() => {
    editorRef.current?.updateOptions(editorOptions(editorSettings, isCompact, layout));
  }, [editorSettings, isCompact, layout]);

  useEffect(() => {
    unacknowledgedValuesRef.current = [];
  }, [path, projectKey]);

  // React can return an earlier keystroke's value after the model already holds later ones.
  // Applying it would erase them, so only values this editor did not emit replace the content.
  useEffect(() => {
    latestValueRef.current = value;
    const caughtUp = editorRef.current?.getModel()?.getValue(undefined, true) === value;
    const acknowledged = unacknowledgedValuesRef.current.indexOf(value);
    if (!caughtUp && acknowledged >= 0) {
      unacknowledgedValuesRef.current.splice(0, acknowledged + 1);
      return;
    }
    unacknowledgedValuesRef.current = [];
    applyExternalValue(editorRef.current, value);
  }, [path, projectKey, value]);

  // Replaces only the part that differs, so a collaborator's concurrent edits elsewhere in the
  // file survive and the cursor stays put.
  function applyExternalValue(editor: Parameters<OnMount>[0] | null, nextValue: string) {
    const model = editor?.getModel();
    if (!editor || !model) return;
    // Monaco keeps a byte order mark out of the text; `true` counts it, so it is never typed in.
    const replacement = textReplacement(model.getValue(undefined, true), nextValue);
    if (!replacement) return;
    const range = monaco.Range.fromPositions(
      model.getPositionAt(replacement.index),
      model.getPositionAt(replacement.index + replacement.remove)
    );
    appliesExternalValueRef.current = true;
    try {
      model.pushEditOperations(editor.getSelections(), [{ range, text: replacement.insert }], () => null);
      model.pushStackElement();
    } finally {
      appliesExternalValueRef.current = false;
    }
  }

  function emitChange(nextValue: string) {
    if (appliesExternalValueRef.current) return;
    unacknowledgedValuesRef.current.push(nextValue);
    onChange(nextValue);
  }

  const onMount: OnMount = (editor, mountedMonaco) => {
    editorRef.current = editor;
    setMountedEditor(editor);
    applyExternalValue(editor, latestValueRef.current);
    mountedMonacoRef.current = mountedMonaco;
    mountedMonaco.editor.setTheme(theme);
    const model = editor.getModel();
    if (model) trackToolingModel(model, projectKey, path);
    // Focusing on a touch screen would raise the on-screen keyboard over the file just opened.
    if (layout === "desktop") editor.focus();
  };

  return (
    <div className="h-full min-h-0 min-w-0 overflow-hidden" ref={hostRef}>
      <Editor
        height={keybindings === "default" ? "100%" : `calc(100% - ${KEYBINDING_STATUS_HEIGHT}px)`}
        language={editorLanguageForPath(path)}
        loading={
          <div className="grid h-full place-items-center bg-surface text-sm text-muted-foreground" role="status">
            {editorText.loading}
          </div>
        }
        defaultValue={value}
        // The value Monaco reports leaves out a byte order mark, which the file keeps.
        onChange={(nextValue) =>
          emitChange(editorRef.current?.getModel()?.getValue(undefined, true) ?? nextValue ?? "")
        }
        onValidate={(markers) => onDiagnosticsChange?.(editorDiagnostics(markers))}
        onMount={onMount}
        options={{
          ...editorOptions(editorSettings, isCompact, layout),
          ariaLabel: formatMessage(editorText.ariaLabel, { path }),
          // A read-only textarea keeps a tap from raising the on-screen keyboard.
          domReadOnly: readOnly && layout !== "desktop",
          inlineSuggest: { enabled: hasInlineCompletion },
          readOnly
        }}
        keepCurrentModel
        path={monacoModelPath(projectKey, path)}
        saveViewState
        theme={theme}
      />
      <div
        aria-label={keybindings === "vim" ? featureText.vimStatus : featureText.emacsStatus}
        aria-live="polite"
        className="box-border overflow-hidden border-t border-border bg-surface px-3 py-0.5 font-mono text-xs text-muted-foreground [&_input]:bg-transparent [&_input]:text-foreground [&_input]:outline-none"
        data-keybindings={keybindings}
        hidden={keybindings === "default"}
        ref={keybindingStatusRef}
        style={{ height: KEYBINDING_STATUS_HEIGHT }}
      />
    </div>
  );
}

function editorDiagnostics(markers: readonly monaco.editor.IMarker[]): EditorDiagnostic[] {
  return markers.map((marker) => ({
    code: typeof marker.code === "string" ? marker.code : marker.code?.value,
    column: marker.startColumn,
    line: marker.startLineNumber,
    message: marker.message,
    severity: marker.severity,
    source: marker.source ?? marker.owner
  }));
}

function editorOptions(
  settings: EditorSettings,
  isCompact: boolean,
  layout: StudioLayout
): monaco.editor.IStandaloneEditorConstructionOptions {
  return {
    ...desktopEditorOptions(settings, isCompact),
    ...(layout === "desktop" ? {} : touchEditorOptions(layout))
  };
}

/**
 * Hover cards open on tap and cover the code, drag-and-drop of a selection fights with scrolling,
 * and smooth caret and scroll animations lag behind a finger. A phone also gives up the gutter and
 * soft-wraps, since it has no room to scroll sideways.
 */
function touchEditorOptions(
  layout: Exclude<StudioLayout, "desktop">
): monaco.editor.IStandaloneEditorConstructionOptions {
  const phone = layout === "phone";
  return {
    cursorSmoothCaretAnimation: "off",
    dragAndDrop: false,
    // The textarea input path is the one mobile keyboards and domReadOnly are known to work with.
    editContext: false,
    hover: { enabled: "off" },
    minimap: { enabled: false },
    scrollbar: { horizontalScrollbarSize: TOUCH_SCROLLBAR_SIZE, verticalScrollbarSize: TOUCH_SCROLLBAR_SIZE },
    smoothScrolling: false,
    stickyScroll: { enabled: false },
    ...(phone
      ? {
          folding: false,
          glyphMargin: false,
          lineNumbersMinChars: PHONE_LINE_NUMBER_CHARACTERS,
          wordWrap: "on"
        }
      : {})
  };
}

function desktopEditorOptions(
  settings: EditorSettings,
  isCompact: boolean
): monaco.editor.IStandaloneEditorConstructionOptions {
  return {
    accessibilitySupport: "auto",
    automaticLayout: true,
    bracketPairColorization: { enabled: true },
    contextmenu: true,
    cursorBlinking: "smooth",
    cursorSmoothCaretAnimation: "on",
    fixedOverflowWidgets: true,
    folding: true,
    foldingHighlight: true,
    fontFamily: "var(--n-font-family-mono)",
    fontSize: settings.fontSize,
    formatOnPaste: true,
    glyphMargin: !isCompact,
    guides: { bracketPairs: true, indentation: true },
    hover: { enabled: "on" },
    lightbulb: { enabled: monaco.editor.ShowLightbulbIconMode.OnCode },
    lineHeight: EDITOR_LINE_HEIGHT,
    lineNumbersMinChars: MIN_LINE_NUMBER_CHARACTERS,
    linkedEditing: true,
    matchBrackets: "always",
    minimap: { enabled: settings.minimap && !isCompact, maxColumn: MINIMAP_MAX_COLUMN, renderCharacters: false },
    multiCursorModifier: "alt",
    occurrencesHighlight: "singleFile",
    padding: EDITOR_PADDING,
    parameterHints: { enabled: true },
    quickSuggestions: true,
    renderLineHighlight: "line",
    renderWhitespace: "selection",
    scrollBeyondLastLine: false,
    selectionHighlight: true,
    showFoldingControls: "mouseover",
    smoothScrolling: true,
    stickyScroll: { enabled: !isCompact, maxLineCount: STICKY_SCROLL_MAX_LINES },
    suggest: { preview: true, showSnippets: true, showWords: true },
    tabCompletion: "on",
    tabSize: EDITOR_TAB_SIZE,
    useShadowDOM: false,
    wordWrap: settings.wordWrap
  };
}
