import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";

export const EDITOR_THEME_PREFERENCES = ["system", "stackblitz-dark", "stackblitz-light", "custom"] as const;

export type EditorThemePreference = (typeof EDITOR_THEME_PREFERENCES)[number];

export const EDITOR_THEME_CHANGE_EVENT = "nuriteo:studio-editor-theme-change";

export function editorThemeOptions(
  t: Pick<Messages, "projectPanels"> = ko,
  customThemeName?: string
): readonly {
  readonly label: string;
  readonly value: EditorThemePreference;
}[] {
  return [
    { label: t.projectPanels.editor.themeSystem, value: "system" },
    { label: "StackBlitz Dark", value: "stackblitz-dark" },
    { label: "StackBlitz Light", value: "stackblitz-light" },
    ...(customThemeName === undefined ? [] : [{ label: customThemeName, value: "custom" as const }])
  ];
}

/** The theme imported from a VS Code theme file, if any: `custom` among the preferences. */
export interface StoredEditorTheme {
  readonly name: string;
  /** A Monaco `IStandaloneThemeData`, as project-vscode-theme.ts made it. */
  readonly data: unknown;
}

const EDITOR_THEME_STORAGE_KEY = "nuriteo:studio-editor-theme:v1";
const CUSTOM_EDITOR_THEME_STORAGE_KEY = "nuriteo:studio-editor-custom-theme:v1";

export function readStoredEditorTheme(): StoredEditorTheme | undefined {
  if (typeof globalThis.localStorage === "undefined") return undefined;
  try {
    const parsed: unknown = JSON.parse(globalThis.localStorage.getItem(CUSTOM_EDITOR_THEME_STORAGE_KEY) ?? "null");
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const { data, name } = parsed as { readonly data?: unknown; readonly name?: unknown };
    return typeof name === "string" && typeof data === "object" && data !== null ? { data, name } : undefined;
  } catch {
    return undefined;
  }
}

/** Stores an imported theme; selecting the `custom` preference then shows it. */
export function writeStoredEditorTheme(theme: StoredEditorTheme): void {
  if (typeof globalThis.localStorage === "undefined") return;
  globalThis.localStorage.setItem(CUSTOM_EDITOR_THEME_STORAGE_KEY, JSON.stringify(theme));
}

export function parseEditorThemePreference(value: string | null | undefined): EditorThemePreference {
  return EDITOR_THEME_PREFERENCES.find((preference) => preference === value) ?? "system";
}

export function readEditorThemePreference(): EditorThemePreference {
  if (typeof globalThis.localStorage === "undefined") return "system";
  return parseEditorThemePreference(globalThis.localStorage.getItem(EDITOR_THEME_STORAGE_KEY));
}

export function writeEditorThemePreference(preference: EditorThemePreference): void {
  if (typeof globalThis.localStorage === "undefined") return;
  globalThis.localStorage.setItem(EDITOR_THEME_STORAGE_KEY, preference);
  globalThis.dispatchEvent(new CustomEvent<EditorThemePreference>(EDITOR_THEME_CHANGE_EVENT, { detail: preference }));
}
