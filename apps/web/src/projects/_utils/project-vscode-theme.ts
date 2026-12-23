import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";

/**
 * Turns a VS Code colour theme (the JSON file an extension ships, comments allowed) into a Monaco
 * theme. Workbench `colors` carry over as they are, since Monaco's editor uses the same keys.
 * TextMate `tokenColors` do not map one to one: Monaco's built-in grammars emit a few token
 * classes (`keyword`, `string`, `type`, `tag`, …), so each class takes the colour of the theme's
 * best-matching scope. Semantic token colours, `include`d files and icon themes are not read.
 */
import type * as Monaco from "monaco-editor";

import { stripJsonComments } from "@/projects/_utils/project-typescript-options.ts";

export interface ImportedEditorTheme {
  readonly name: string;
  readonly data: Monaco.editor.IStandaloneThemeData;
}

export type VsCodeThemeResult =
  | { readonly ok: true; readonly theme: ImportedEditorTheme }
  | { readonly ok: false; readonly message: string };

interface TokenColor {
  readonly scopes: readonly string[];
  readonly foreground?: string | undefined;
  readonly background?: string | undefined;
  readonly fontStyle?: string | undefined;
}

/** Monaco token class → TextMate scopes to take its colour from, most preferred first. */
const MONACO_TOKEN_SCOPES: readonly (readonly [string, readonly string[]])[] = [
  ["comment", ["comment"]],
  ["string", ["string.quoted", "string"]],
  ["string.escape", ["constant.character.escape"]],
  ["number", ["constant.numeric"]],
  ["regexp", ["string.regexp"]],
  ["keyword", ["keyword.control", "keyword", "storage.type", "storage"]],
  ["operator", ["keyword.operator"]],
  ["type", ["entity.name.type", "support.type", "entity.name.class", "storage.type"]],
  ["type.identifier", ["entity.name.type", "entity.name.class", "support.class", "support.type"]],
  ["identifier", ["variable.other.readwrite", "variable.other", "variable"]],
  ["tag", ["entity.name.tag"]],
  ["metatag", ["entity.name.tag", "meta.tag"]],
  ["attribute.name", ["entity.other.attribute-name"]],
  ["attribute.value", ["string.quoted", "string"]],
  ["string.key.json", ["support.type.property-name.json", "support.type.property-name"]],
  ["string.value.json", ["string.quoted", "string"]],
  ["predefined", ["support.function"]],
  ["variable", ["variable.other", "variable"]],
  ["constant", ["constant.language", "constant"]]
];

const HEX_COLOR = /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/iu;

export function parseVsCodeTheme(
  text: string,
  fallbackName?: string,
  t: Pick<Messages, "studioFeatures"> = ko
): VsCodeThemeResult {
  const e = t.studioFeatures.editor;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonComments(text).replace(/,(\s*[}\]])/gu, "$1"));
  } catch {
    return { message: e.themeNotJson, ok: false };
  }
  if (!isRecord(parsed)) return { message: e.themeNotObject, ok: false };
  const colors = isRecord(parsed.colors) ? workbenchColors(parsed.colors) : {};
  const tokenColors = Array.isArray(parsed.tokenColors) ? parsed.tokenColors.flatMap(readTokenColor) : [];
  if (Object.keys(colors).length === 0 && tokenColors.length === 0) {
    return { message: e.themeNotColorTheme, ok: false };
  }
  const name =
    typeof parsed.name === "string" && parsed.name.trim().length > 0
      ? parsed.name.trim()
      : (fallbackName ?? e.themeFallbackName);
  return {
    ok: true,
    theme: {
      data: {
        base: themeBase(parsed.type, colors["editor.background"]),
        colors,
        inherit: true,
        rules: tokenRules(tokenColors)
      },
      name
    }
  };
}

function workbenchColors(source: Readonly<Record<string, unknown>>): Record<string, string> {
  const colors: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    const color = normalizeColor(value);
    if (color !== undefined) colors[key] = color;
  }
  return colors;
}

function readTokenColor(entry: unknown): TokenColor[] {
  if (!isRecord(entry) || !isRecord(entry.settings)) return [];
  return [
    {
      background: normalizeColor(entry.settings.background),
      fontStyle: typeof entry.settings.fontStyle === "string" ? entry.settings.fontStyle : undefined,
      foreground: normalizeColor(entry.settings.foreground),
      // A selector like `source.ts keyword` applies its last segment; that is the part Monaco can match.
      scopes: scopeSelectors(entry.scope)
        .map((item) => item.trim().split(/\s+/u).at(-1) ?? "")
        .filter((item) => item.length > 0)
    }
  ];
}

function scopeSelectors(scope: unknown): string[] {
  if (typeof scope === "string") return scope.split(",");
  if (Array.isArray(scope)) return scope.filter((item): item is string => typeof item === "string");
  return [];
}

function tokenRules(tokenColors: readonly TokenColor[]): Monaco.editor.ITokenThemeRule[] {
  const rules: Monaco.editor.ITokenThemeRule[] = [];
  const defaults = tokenColors.find((entry) => entry.scopes.length === 0);
  if (defaults !== undefined && (defaults.foreground !== undefined || defaults.background !== undefined)) {
    rules.push(withColors({ token: "" }, defaults));
  }
  for (const [token, candidates] of MONACO_TOKEN_SCOPES) {
    const match = bestTokenColor(tokenColors, candidates);
    if (match !== undefined) rules.push(withColors({ token }, match));
  }
  return rules;
}

/** The entry whose scope selects the first candidate that any entry selects; the more specific scope wins, then the later entry. */
function bestTokenColor(tokenColors: readonly TokenColor[], candidates: readonly string[]): TokenColor | undefined {
  for (const candidate of candidates) {
    let best: { readonly entry: TokenColor; readonly specificity: number } | undefined;
    for (const entry of tokenColors) {
      if (entry.foreground === undefined && entry.fontStyle === undefined) continue;
      for (const scope of entry.scopes) {
        if (scope !== candidate && !candidate.startsWith(`${scope}.`)) continue;
        if (best === undefined || scope.length >= best.specificity) best = { entry, specificity: scope.length };
      }
    }
    if (best !== undefined) return best.entry;
  }
  return undefined;
}

function withColors(rule: Monaco.editor.ITokenThemeRule, entry: TokenColor): Monaco.editor.ITokenThemeRule {
  const colored = { ...rule };
  if (entry.foreground !== undefined) colored.foreground = entry.foreground.slice(1);
  if (entry.background !== undefined) colored.background = entry.background.slice(1);
  if (entry.fontStyle !== undefined) colored.fontStyle = entry.fontStyle;
  return colored;
}

function themeBase(type: unknown, background: string | undefined): Monaco.editor.BuiltinTheme {
  if (type === "light") return "vs";
  if (type === "dark") return "vs-dark";
  if (type === "hc" || type === "hcDark") return "hc-black";
  if (type === "hcLight") return "hc-light";
  return background !== undefined && luminance(background) > 0.5 ? "vs" : "vs-dark";
}

/** `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa` as `#RRGGBB(AA)`; anything else is dropped. */
export function normalizeColor(value: unknown): string | undefined {
  if (typeof value !== "string" || !HEX_COLOR.test(value)) return undefined;
  const digits = value.slice(1);
  const expanded = digits.length <= 4 ? [...digits].map((digit) => digit + digit).join("") : digits;
  return `#${expanded.toUpperCase()}`;
}

function luminance(color: string): number {
  const [red = 0, green = 0, blue = 0] = [1, 3, 5].map(
    (start) => Number.parseInt(color.slice(start, start + 2), 16) / 255
  );
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
