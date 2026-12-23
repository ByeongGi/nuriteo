import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";

export const EDITOR_FONT_SIZES = [12, 13, 14, 16, 18] as const;

export type EditorFontSize = (typeof EDITOR_FONT_SIZES)[number];
export type EditorWordWrap = "off" | "on";
export const EDITOR_KEYBINDINGS = ["default", "vim", "emacs"] as const;
/** The key bindings mode: Monaco's own (VS Code's), Vim (monaco-vim) or Emacs (monaco-emacs). */
export type EditorKeybindings = (typeof EDITOR_KEYBINDINGS)[number];

export function editorKeybindingOptions(
  t: Pick<Messages, "studioFeatures"> = ko
): readonly { readonly label: string; readonly value: EditorKeybindings }[] {
  return [
    { label: t.studioFeatures.editor.keybindingsDefault, value: "default" },
    { label: "Vim", value: "vim" },
    { label: "Emacs", value: "emacs" }
  ];
}

export const EDITOR_KEYBINDING_OPTIONS = editorKeybindingOptions();

export interface EditorSettings {
  readonly fontSize: EditorFontSize;
  /** Formats the file with Prettier before it is saved. */
  readonly formatOnSave: boolean;
  /** Shows ESLint's findings for projects that use ESLint. */
  readonly lint: boolean;
  readonly keybindings: EditorKeybindings;
  readonly minimap: boolean;
  readonly wordWrap: EditorWordWrap;
}

export const DEFAULT_EDITOR_SETTINGS: EditorSettings = {
  fontSize: 13,
  formatOnSave: false,
  lint: true,
  keybindings: "default",
  minimap: true,
  wordWrap: "off"
};

const EDITOR_SETTINGS_STORAGE_KEY = "nuriteo:studio-editor-settings:v1";

interface JsonRecord {
  readonly [key: string]: unknown;
}

export function parseEditorFontSize(value: unknown): EditorFontSize {
  const fontSize = EDITOR_FONT_SIZES.find((size) => size === value || String(size) === value);
  return fontSize ?? DEFAULT_EDITOR_SETTINGS.fontSize;
}

export function parseEditorKeybindings(value: unknown): EditorKeybindings {
  return EDITOR_KEYBINDINGS.find((mode) => mode === value) ?? DEFAULT_EDITOR_SETTINGS.keybindings;
}

export function parseEditorSettings(value: string | null | undefined): EditorSettings {
  if (value === null || value === undefined) return DEFAULT_EDITOR_SETTINGS;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!isRecord(parsed)) return DEFAULT_EDITOR_SETTINGS;
    return {
      fontSize: parseEditorFontSize(parsed.fontSize),
      formatOnSave:
        typeof parsed.formatOnSave === "boolean" ? parsed.formatOnSave : DEFAULT_EDITOR_SETTINGS.formatOnSave,
      lint: typeof parsed.lint === "boolean" ? parsed.lint : DEFAULT_EDITOR_SETTINGS.lint,
      keybindings: parseEditorKeybindings(parsed.keybindings),
      minimap: typeof parsed.minimap === "boolean" ? parsed.minimap : DEFAULT_EDITOR_SETTINGS.minimap,
      wordWrap: parsed.wordWrap === "on" ? "on" : "off"
    };
  } catch {
    return DEFAULT_EDITOR_SETTINGS;
  }
}

export function readEditorSettings(): EditorSettings {
  if (typeof globalThis.localStorage === "undefined") return DEFAULT_EDITOR_SETTINGS;
  return parseEditorSettings(globalThis.localStorage.getItem(EDITOR_SETTINGS_STORAGE_KEY));
}

export function writeEditorSettings(settings: EditorSettings): void {
  if (typeof globalThis.localStorage === "undefined") return;
  globalThis.localStorage.setItem(EDITOR_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
