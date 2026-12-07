"use client";

import Editor, { loader } from "@monaco-editor/react";
import type { OnMount } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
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
import { useEffect, useRef, useState } from "react";

import { editorLanguageForPath } from "@/projects/_utils/project-editor-language.ts";
import { DEFAULT_EDITOR_SETTINGS } from "@/projects/_utils/project-editor-settings.ts";
import type { EditorSettings } from "@/projects/_utils/project-editor-settings.ts";
import { EDITOR_THEME_CHANGE_EVENT, parseEditorThemePreference } from "@/projects/_utils/project-editor-theme.ts";
import type { EditorThemePreference } from "@/projects/_utils/project-editor-theme.ts";
import { defineProjectMonacoThemes, resolveProjectMonacoTheme } from "@/projects/_utils/project-monaco-theme.ts";
import { configureMonacoTypeScript, disposeProjectMonacoWorkspace, monacoModelPath, syncProjectMonacoWorkspace } from "@/projects/_utils/project-monaco-workspace.ts";
import type { RuntimeWorkspaceFile } from "#src/runtime/runtime-adapter.ts";

loader.config({ monaco });
configureMonacoTypeScript();
defineProjectMonacoThemes(monaco);

const COMPACT_EDITOR_WIDTH = 520;
const EDITOR_LINE_HEIGHT = 22;
const EDITOR_PADDING = {
  bottom: 12,
  top: 12
} as const;
const EDITOR_TAB_SIZE = 2;
const MIN_LINE_NUMBER_CHARACTERS = 3;
const MINIMAP_MAX_COLUMN = 80;
const STICKY_SCROLL_MAX_LINES = 5;

if (typeof globalThis.Worker !== "undefined") {
  globalThis.MonacoEnvironment = {
    getWorker(_moduleId: string, label: string) {
      if (label === "json") {
        return new Worker(new URL("../../../node_modules/monaco-editor/esm/vs/language/json/json.worker.js", import.meta.url), { type: "module" });
      }
      if (label === "css" || label === "scss" || label === "less") {
        return new Worker(new URL("../../../node_modules/monaco-editor/esm/vs/language/css/css.worker.js", import.meta.url), { type: "module" });
      }
      if (label === "html" || label === "handlebars" || label === "razor") {
        return new Worker(new URL("../../../node_modules/monaco-editor/esm/vs/language/html/html.worker.js", import.meta.url), { type: "module" });
      }
      if (label === "typescript" || label === "javascript") {
        return new Worker(new URL("../../../node_modules/monaco-editor/esm/vs/language/typescript/ts.worker.js", import.meta.url), { type: "module" });
      }
      return new Worker(new URL("../../../node_modules/monaco-editor/esm/vs/editor/editor.worker.js", import.meta.url), { type: "module" });
    }
  };
}

interface Props {
  readonly editorSettings?: EditorSettings | undefined;
  readonly formatRequestId?: number | undefined;
  readonly path: string;
  readonly priorityPaths?: readonly string[] | undefined;
  readonly projectKey: string;
  readonly readOnly: boolean;
  readonly readWorkspaceText?: ((path: string) => string) | undefined;
  readonly revealPosition?: EditorPositionRequest | undefined;
  readonly themePreference: EditorThemePreference;
  readonly value: string;
  readonly workspaceFiles?: readonly RuntimeWorkspaceFile[] | undefined;
  readonly onChange: (value: string) => void;
  readonly onDiagnosticsChange?: (diagnostics: readonly EditorDiagnostic[]) => void;
}

export interface EditorDiagnostic {
  readonly column: number;
  readonly line: number;
  readonly message: string;
  readonly severity: number;
}

export interface EditorPositionRequest {
  readonly column: number;
  readonly line: number;
  readonly requestId: number;
}

export function ProjectMonacoEditor({ editorSettings = DEFAULT_EDITOR_SETTINGS, formatRequestId, onChange, onDiagnosticsChange, path, priorityPaths = [], projectKey, readOnly, readWorkspaceText, revealPosition, themePreference, value, workspaceFiles }: Props) {
  const editorRef = useRef<Parameters<OnMount>[0] | null>(null);
  const mountedMonacoRef = useRef<Parameters<OnMount>[1] | null>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const latestValueRef = useRef(value);
  const unacknowledgedValuesRef = useRef<string[]>([]);
  const appliesExternalValueRef = useRef(false);
  const synchronizesWorkspace = workspaceFiles !== undefined;
  const [isCompact, setIsCompact] = useState(false);
  const [theme, setTheme] = useState(() => resolveProjectMonacoTheme(themePreference));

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

  useEffect(() => () => {
    if (synchronizesWorkspace) disposeProjectMonacoWorkspace(projectKey);
  }, [projectKey, synchronizesWorkspace]);

  useEffect(() => {
    editorRef.current?.updateOptions(editorOptions(editorSettings, isCompact));
  }, [editorSettings, isCompact]);

  useEffect(() => {
    unacknowledgedValuesRef.current = [];
  }, [path, projectKey]);

  // React can return an earlier keystroke's value after the model already holds later ones.
  // Applying it would erase them, so only values this editor did not emit replace the content.
  useEffect(() => {
    latestValueRef.current = value;
    const caughtUp = editorRef.current?.getModel()?.getValue() === value;
    const acknowledged = unacknowledgedValuesRef.current.indexOf(value);
    if (!caughtUp && acknowledged >= 0) {
      unacknowledgedValuesRef.current.splice(0, acknowledged + 1);
      return;
    }
    unacknowledgedValuesRef.current = [];
    applyExternalValue(editorRef.current, value);
  }, [path, projectKey, value]);

  function applyExternalValue(editor: Parameters<OnMount>[0] | null, nextValue: string) {
    const model = editor?.getModel();
    if (!editor || !model || model.getValue() === nextValue) return;
    appliesExternalValueRef.current = true;
    try {
      model.pushEditOperations(editor.getSelections(), [{ range: model.getFullModelRange(), text: nextValue }], () => null);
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
    applyExternalValue(editor, latestValueRef.current);
    mountedMonacoRef.current = mountedMonaco;
    mountedMonaco.editor.setTheme(theme);
    editor.focus();
  };

  return (
    <div className="h-full min-h-0 min-w-0 overflow-hidden" ref={hostRef}>
      <Editor
        height="100%"
        language={editorLanguageForPath(path)}
        loading={<div className="grid h-full place-items-center bg-surface text-sm text-muted-foreground" role="status">코드 편집기를 준비하는 중…</div>}
        defaultValue={value}
        onChange={(nextValue) => emitChange(nextValue ?? "")}
        onValidate={(markers) => onDiagnosticsChange?.(markers.map((marker) => ({
          column: marker.startColumn,
          line: marker.startLineNumber,
          message: marker.message,
          severity: marker.severity
        })))}
        onMount={onMount}
        options={{
          ...editorOptions(editorSettings, isCompact),
          ariaLabel: `${path} 편집기`,
          readOnly
        }}
        keepCurrentModel
        path={monacoModelPath(projectKey, path)}
        saveViewState
        theme={theme}
      />
    </div>
  );
}

function editorOptions(settings: EditorSettings, isCompact: boolean): monaco.editor.IStandaloneEditorConstructionOptions {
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
