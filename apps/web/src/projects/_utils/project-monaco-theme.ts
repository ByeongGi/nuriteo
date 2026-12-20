import type * as Monaco from "monaco-editor";

import { readStoredEditorTheme } from "@/projects/_utils/project-editor-theme.ts";
import type { EditorThemePreference } from "@/projects/_utils/project-editor-theme.ts";

export const STACKBLITZ_DARK_THEME = "nuriteo-stackblitz-dark";
export const STACKBLITZ_LIGHT_THEME = "nuriteo-stackblitz-light";

export const IMPORTED_THEME = "nuriteo-imported";

export type ProjectMonacoTheme = typeof IMPORTED_THEME | typeof STACKBLITZ_DARK_THEME | typeof STACKBLITZ_LIGHT_THEME;

let importedThemeDefined = false;

/** (Re)defines the imported VS Code theme from storage; false when there is none or it does not load. */
export function defineImportedMonacoTheme(monaco: typeof Monaco): boolean {
  const stored = readStoredEditorTheme();
  if (stored === undefined) return false;
  try {
    monaco.editor.defineTheme(IMPORTED_THEME, stored.data as Monaco.editor.IStandaloneThemeData);
    importedThemeDefined = true;
  } catch {
    importedThemeDefined = false;
  }
  return importedThemeDefined;
}

export function defineProjectMonacoThemes(monaco: typeof Monaco): void {
  defineImportedMonacoTheme(monaco);
  monaco.editor.defineTheme(STACKBLITZ_DARK_THEME, {
    base: "vs-dark",
    inherit: true,
    rules: [
      { foreground: "747987", token: "comment" },
      { foreground: "f07178", token: "string" },
      { foreground: "c792ea", token: "keyword" },
      { foreground: "89ddff", token: "number" },
      { foreground: "82aaff", token: "type.identifier" },
      { foreground: "addb67", token: "identifier.function" },
      { foreground: "f78c6c", token: "delimiter" }
    ],
    colors: {
      "foreground": "#D7DAE0",
      "focusBorder": "#82AAFF",
      "descriptionForeground": "#9A9EAA",
      "errorForeground": "#FF6B78",
      "input.background": "#15161B",
      "input.foreground": "#D7DAE0",
      "input.border": "#454955",
      "input.placeholderForeground": "#747987",
      "inputOption.activeBackground": "#3B4254",
      "inputOption.activeBorder": "#82AAFF",
      "inputOption.activeForeground": "#FFFFFF",
      "dropdown.background": "#202127",
      "dropdown.foreground": "#D7DAE0",
      "dropdown.border": "#454955",
      "list.activeSelectionBackground": "#343946",
      "list.activeSelectionForeground": "#FFFFFF",
      "list.focusBackground": "#343946",
      "list.focusForeground": "#FFFFFF",
      "list.hoverBackground": "#292C34",
      "list.hoverForeground": "#FFFFFF",
      "list.inactiveSelectionBackground": "#2B2F3A",
      "list.inactiveSelectionForeground": "#D7DAE0",
      "list.highlightForeground": "#89DDFF",
      "quickInput.background": "#202127",
      "quickInput.foreground": "#D7DAE0",
      "quickInputList.focusBackground": "#343946",
      "quickInputList.focusForeground": "#FFFFFF",
      "quickInputList.focusIconForeground": "#89DDFF",
      "pickerGroup.border": "#343640",
      "pickerGroup.foreground": "#89DDFF",
      "editor.background": "#15161B",
      "editor.foreground": "#D7DAE0",
      "editor.lineHighlightBackground": "#1B1D23",
      "editor.selectionBackground": "#3B425480",
      "editor.inactiveSelectionBackground": "#30364670",
      // A caret colour no token uses, so it stays visible among light text and over a selection.
      "editorCursor.foreground": "#FFCC00",
      "editorLineNumber.foreground": "#858995",
      "editorLineNumber.activeForeground": "#D7DAE0",
      "editorGutter.background": "#15161B",
      "editorIndentGuide.background1": "#2B2E37",
      "editorIndentGuide.activeBackground1": "#4A4E5B",
      "editor.findMatchBackground": "#8A6D1F99",
      "editor.findMatchHighlightBackground": "#5A4B2470",
      "editor.findRangeHighlightBackground": "#3B425440",
      "editor.wordHighlightBackground": "#3B42545C",
      "editor.wordHighlightStrongBackground": "#4B536870",
      "editorBracketMatch.background": "#3B425466",
      "editorBracketMatch.border": "#82AAFF",
      "editorWhitespace.foreground": "#3C404A",
      "editorCodeLens.foreground": "#747987",
      "editorLink.activeForeground": "#89DDFF",
      "editorError.foreground": "#FF6B78",
      "editorWarning.foreground": "#FFCB6B",
      "editorInfo.foreground": "#82AAFF",
      "editorStickyScroll.background": "#15161B",
      "editorStickyScrollHover.background": "#202127",
      "editorWidget.background": "#202127",
      "editorWidget.foreground": "#D7DAE0",
      "editorWidget.border": "#343640",
      "editorWidget.resizeBorder": "#82AAFF",
      "editorSuggestWidget.background": "#202127",
      "editorSuggestWidget.foreground": "#D7DAE0",
      "editorSuggestWidget.border": "#343640",
      "editorSuggestWidget.selectedBackground": "#343946",
      "editorSuggestWidget.highlightForeground": "#89DDFF",
      "editorSuggestWidget.focusHighlightForeground": "#89DDFF",
      "editorHoverWidget.background": "#202127",
      "editorHoverWidget.foreground": "#D7DAE0",
      "editorHoverWidget.border": "#343640",
      "editorHoverWidget.statusBarBackground": "#292B32",
      "editorInlayHint.background": "#2B2E37",
      "editorInlayHint.foreground": "#A9ADBA",
      "editorMarkerNavigation.background": "#202127",
      "menu.background": "#202127",
      "menu.foreground": "#D7DAE0",
      "menu.selectionBackground": "#343946",
      "menu.selectionForeground": "#FFFFFF",
      "menu.separatorBackground": "#343640",
      "menu.border": "#343640",
      "widget.shadow": "#00000066",
      "badge.background": "#3B4254",
      "badge.foreground": "#FFFFFF",
      "keybindingLabel.background": "#2B2E37",
      "keybindingLabel.foreground": "#D7DAE0",
      "keybindingLabel.border": "#454955",
      "keybindingLabel.bottomBorder": "#15161B",
      "editorBracketHighlight.foreground1": "#FFD580",
      "editorBracketHighlight.foreground2": "#82AAFF",
      "editorBracketHighlight.foreground3": "#C792EA",
      "scrollbarSlider.background": "#6A6E7A40",
      "scrollbarSlider.hoverBackground": "#6A6E7A66",
      "scrollbarSlider.activeBackground": "#6A6E7A88",
      "scrollbar.shadow": "#00000055",
      "minimap.background": "#15161B",
      "minimap.selectionHighlight": "#3B425480",
      "minimap.findMatchHighlight": "#8A6D1F99",
      "minimap.errorHighlight": "#FF6B78",
      "minimap.warningHighlight": "#FFCB6B"
    }
  });

  monaco.editor.defineTheme(STACKBLITZ_LIGHT_THEME, {
    base: "vs",
    inherit: true,
    rules: [
      { foreground: "6A737D", token: "comment" },
      { foreground: "C23B4A", token: "string" },
      { foreground: "8E44AD", token: "keyword" },
      { foreground: "00758F", token: "number" },
      { foreground: "315EBA", token: "type.identifier" },
      { foreground: "1F6E43", token: "identifier.function" },
      { foreground: "B14B24", token: "delimiter" }
    ],
    colors: {
      "foreground": "#24262B",
      "focusBorder": "#315EBA",
      "descriptionForeground": "#676B75",
      "errorForeground": "#C6283D",
      "input.background": "#FFFFFF",
      "input.foreground": "#24262B",
      "input.border": "#C8CBD2",
      "input.placeholderForeground": "#7B7F89",
      "inputOption.activeBackground": "#DCE9FF",
      "inputOption.activeBorder": "#315EBA",
      "inputOption.activeForeground": "#174EA6",
      "dropdown.background": "#FFFFFF",
      "dropdown.foreground": "#24262B",
      "dropdown.border": "#C8CBD2",
      "list.activeSelectionBackground": "#DCE9FF",
      "list.activeSelectionForeground": "#174EA6",
      "list.focusBackground": "#E9F1FF",
      "list.focusForeground": "#174EA6",
      "list.hoverBackground": "#F1F3F6",
      "list.hoverForeground": "#24262B",
      "list.inactiveSelectionBackground": "#EDF3FC",
      "list.inactiveSelectionForeground": "#24262B",
      "list.highlightForeground": "#315EBA",
      "quickInput.background": "#FFFFFF",
      "quickInput.foreground": "#24262B",
      "quickInputList.focusBackground": "#E9F1FF",
      "quickInputList.focusForeground": "#174EA6",
      "quickInputList.focusIconForeground": "#315EBA",
      "pickerGroup.border": "#D6D8DD",
      "pickerGroup.foreground": "#315EBA",
      "editor.background": "#FFFFFF",
      "editor.foreground": "#24262B",
      "editor.lineHighlightBackground": "#F5F6F8",
      "editor.selectionBackground": "#B7D4FF99",
      "editor.inactiveSelectionBackground": "#D7E5FA80",
      "editorCursor.foreground": "#24262B",
      "editorLineNumber.foreground": "#6C707A",
      "editorLineNumber.activeForeground": "#4A4D55",
      "editorGutter.background": "#FFFFFF",
      "editorIndentGuide.background1": "#E3E5E8",
      "editorIndentGuide.activeBackground1": "#B8BCC4",
      "editor.findMatchBackground": "#FFD86699",
      "editor.findMatchHighlightBackground": "#FFE9A066",
      "editor.findRangeHighlightBackground": "#D7E5FA66",
      "editor.wordHighlightBackground": "#D7E5FA80",
      "editor.wordHighlightStrongBackground": "#B7D4FF80",
      "editorBracketMatch.background": "#DCE9FF99",
      "editorBracketMatch.border": "#315EBA",
      "editorWhitespace.foreground": "#D6D8DD",
      "editorCodeLens.foreground": "#7B7F89",
      "editorLink.activeForeground": "#315EBA",
      "editorError.foreground": "#C6283D",
      "editorWarning.foreground": "#A15C00",
      "editorInfo.foreground": "#315EBA",
      "editorStickyScroll.background": "#FFFFFF",
      "editorStickyScrollHover.background": "#F1F3F6",
      "editorWidget.background": "#FFFFFF",
      "editorWidget.foreground": "#24262B",
      "editorWidget.border": "#D6D8DD",
      "editorWidget.resizeBorder": "#315EBA",
      "editorSuggestWidget.background": "#FFFFFF",
      "editorSuggestWidget.foreground": "#24262B",
      "editorSuggestWidget.border": "#D6D8DD",
      "editorSuggestWidget.selectedBackground": "#E9F1FF",
      "editorSuggestWidget.highlightForeground": "#315EBA",
      "editorSuggestWidget.focusHighlightForeground": "#315EBA",
      "editorHoverWidget.background": "#FFFFFF",
      "editorHoverWidget.foreground": "#24262B",
      "editorHoverWidget.border": "#D6D8DD",
      "editorHoverWidget.statusBarBackground": "#F1F3F6",
      "editorInlayHint.background": "#EDF0F4",
      "editorInlayHint.foreground": "#555A65",
      "editorMarkerNavigation.background": "#FFFFFF",
      "menu.background": "#FFFFFF",
      "menu.foreground": "#24262B",
      "menu.selectionBackground": "#E9F1FF",
      "menu.selectionForeground": "#174EA6",
      "menu.separatorBackground": "#E3E5E8",
      "menu.border": "#D6D8DD",
      "widget.shadow": "#0000002E",
      "badge.background": "#DCE9FF",
      "badge.foreground": "#174EA6",
      "keybindingLabel.background": "#EDF0F4",
      "keybindingLabel.foreground": "#3F434C",
      "keybindingLabel.border": "#C8CBD2",
      "keybindingLabel.bottomBorder": "#B8BCC4",
      "editorBracketHighlight.foreground1": "#9C6500",
      "editorBracketHighlight.foreground2": "#315EBA",
      "editorBracketHighlight.foreground3": "#8E44AD",
      "scrollbarSlider.background": "#767A8540",
      "scrollbarSlider.hoverBackground": "#767A8566",
      "scrollbarSlider.activeBackground": "#767A8588",
      "scrollbar.shadow": "#00000026",
      "minimap.background": "#FFFFFF",
      "minimap.selectionHighlight": "#B7D4FF99",
      "minimap.findMatchHighlight": "#FFD86699",
      "minimap.errorHighlight": "#C6283D",
      "minimap.warningHighlight": "#A15C00"
    }
  });
}

export function resolveProjectMonacoTheme(preference: EditorThemePreference): ProjectMonacoTheme {
  if (preference === "custom" && importedThemeDefined) return IMPORTED_THEME;
  if (preference === "stackblitz-dark") return STACKBLITZ_DARK_THEME;
  if (preference === "stackblitz-light") return STACKBLITZ_LIGHT_THEME;
  return prefersDarkEditor() ? STACKBLITZ_DARK_THEME : STACKBLITZ_LIGHT_THEME;
}

function prefersDarkEditor(): boolean {
  if (typeof document !== "undefined") {
    const configuredTheme = document.documentElement.dataset.themeMode;
    if (configuredTheme === "dark") return true;
    if (configuredTheme === "light") return false;
  }
  return typeof globalThis.matchMedia !== "undefined" && globalThis.matchMedia("(prefers-color-scheme: dark)").matches;
}
