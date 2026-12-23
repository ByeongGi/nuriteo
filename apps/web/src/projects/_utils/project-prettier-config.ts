/**
 * Which Prettier options a project file formats with, found the way Prettier finds them: the
 * nearest directory with a config file wins, `overrides` apply by glob, and `.prettierignore` (plus
 * `.gitignore`, which Prettier 3 also reads) at the project root can exclude the file.
 */
import {
  ancestorDirectories,
  exportedObjectLiteral,
  isConfigRecord,
  isIgnoredByRules,
  joinPath,
  matchesGlob,
  parseFlatYaml,
  parseRelaxedJson
} from "@/projects/_utils/project-config-text.ts";
import type { ConfigRecord } from "@/projects/_utils/project-config-text.ts";
import { formatMessage } from "#src/i18n/format.ts";
import type { Messages } from "#src/i18n/messages/index.ts";

/** Editor tooling text in the viewer's language. */
export type ToolingCopy = Messages["embed"]["tooling"];

/** Reads a project-relative file; undefined when the project has no such file. */
export type ReadProjectText = (path: string) => string | undefined;

export type PrettierConfigResolution =
  | { readonly kind: "ready"; readonly configPath: string | undefined; readonly options: PrettierFileOptions }
  | { readonly kind: "ignored"; readonly ignorePath: string }
  | { readonly kind: "unsupported-file" }
  | { readonly kind: "invalid-config"; readonly configPath: string; readonly reason: PrettierConfigProblem };

export type PrettierConfigProblem = "unreadable" | "dynamic" | "shared-config" | "toml";

/** The options passed to `format`, `parser` included; plugins the project names are not loaded. */
export interface PrettierFileOptions {
  readonly [option: string]: boolean | number | string;
  readonly parser: string;
}

/** Prettier's own search order within one directory. */
const CONFIG_FILES = [
  "package.json",
  ".prettierrc",
  ".prettierrc.json",
  ".prettierrc.yaml",
  ".prettierrc.yml",
  ".prettierrc.json5",
  ".prettierrc.js",
  "prettier.config.js",
  ".prettierrc.ts",
  "prettier.config.ts",
  ".prettierrc.mjs",
  "prettier.config.mjs",
  ".prettierrc.mts",
  "prettier.config.mts",
  ".prettierrc.cjs",
  "prettier.config.cjs",
  ".prettierrc.cts",
  "prettier.config.cts",
  ".prettierrc.toml"
] as const;

const IGNORE_FILES = [".gitignore", ".prettierignore"] as const;
const ALWAYS_IGNORED = "node_modules/\n.git/\n";

/** Formatting options a config may set; `plugins` and the rest are left out. */
const FORMAT_OPTIONS = new Set([
  "arrowParens",
  "bracketSameLine",
  "bracketSpacing",
  "embeddedLanguageFormatting",
  "endOfLine",
  "experimentalOperatorPosition",
  "experimentalTernaries",
  "htmlWhitespaceSensitivity",
  "jsxSingleQuote",
  "objectWrap",
  "parser",
  "printWidth",
  "proseWrap",
  "quoteProps",
  "semi",
  "singleAttributePerLine",
  "singleQuote",
  "tabWidth",
  "trailingComma",
  "useTabs",
  "vueIndentScriptAndStyle"
]);

const PARSER_BY_EXTENSION: Readonly<Record<string, string>> = {
  cjs: "babel",
  css: "css",
  cts: "typescript",
  gql: "graphql",
  graphql: "graphql",
  htm: "html",
  html: "html",
  js: "babel",
  json: "json",
  json5: "json5",
  jsonc: "jsonc",
  jsx: "babel",
  less: "less",
  markdown: "markdown",
  md: "markdown",
  mjs: "babel",
  mts: "typescript",
  scss: "scss",
  ts: "typescript",
  tsx: "typescript",
  vue: "vue",
  yaml: "yaml",
  yml: "yaml"
};

/** Files Prettier formats with `json-stringify`, as npm writes them. */
const JSON_STRINGIFY_FILES = new Set(["package.json", "package-lock.json", "composer.json"]);

/** The parser Prettier infers for a path; undefined when the bundled plugins cannot format it. */
export function prettierParserForPath(path: string): string | undefined {
  const name = path.split("/").at(-1) ?? path;
  if (JSON_STRINGIFY_FILES.has(name)) return "json-stringify";
  if (name === ".prettierrc" || name === ".babelrc" || name === ".eslintrc") return "json";
  const extension = name.includes(".") ? name.split(".").at(-1)?.toLowerCase() : undefined;
  return extension === undefined ? undefined : PARSER_BY_EXTENSION[extension];
}

export function resolvePrettierConfig(path: string, readText: ReadProjectText): PrettierConfigResolution {
  for (const ignorePath of IGNORE_FILES) {
    const rules = readText(ignorePath);
    if (rules !== undefined && isIgnoredByRules(path, rules)) return { kind: "ignored", ignorePath };
  }
  if (isIgnoredByRules(path, ALWAYS_IGNORED)) return { kind: "ignored", ignorePath: ".prettierignore" };
  const inferredParser = prettierParserForPath(path);
  const found = findConfig(path, readText);
  if (found?.kind === "invalid") return { kind: "invalid-config", configPath: found.path, reason: found.reason };
  const config = found?.config ?? {};
  const configDirectory = found === undefined ? "" : found.path.split("/").slice(0, -1).join("/");
  const merged = applyOverrides(config, relativeTo(configDirectory, path));
  const parser = typeof merged.parser === "string" ? merged.parser : inferredParser;
  if (parser === undefined) return { kind: "unsupported-file" };
  return { kind: "ready", configPath: found?.path, options: { ...formatOptions(merged), parser } };
}

type FoundConfig =
  | { readonly kind: "config"; readonly path: string; readonly config: ConfigRecord }
  | { readonly kind: "invalid"; readonly path: string; readonly reason: PrettierConfigProblem };

function findConfig(path: string, readText: ReadProjectText): FoundConfig | undefined {
  for (const directory of ancestorDirectories(path)) {
    for (const name of CONFIG_FILES) {
      const configPath = joinPath(directory, name);
      const source = readText(configPath);
      if (source === undefined) continue;
      if (name === "package.json") {
        const manifest = parseRelaxedJson(source);
        if (!isConfigRecord(manifest) || !("prettier" in manifest)) continue;
        return configFromValue(configPath, manifest.prettier);
      }
      return configFromValue(configPath, parseConfigSource(name, source));
    }
  }
  return undefined;
}

function parseConfigSource(name: string, source: string): unknown {
  if (name.endsWith(".toml")) return TOML;
  if (/\.[cm]?[jt]s$/u.test(name)) return exportedObjectLiteral(source) ?? DYNAMIC;
  if (name.endsWith(".yaml") || name.endsWith(".yml")) return parseFlatYaml(source);
  if (source.trim() === "") return {};
  // `.prettierrc` holds JSON or YAML.
  return parseRelaxedJson(source) ?? (name === ".prettierrc" ? parseFlatYaml(source) : undefined);
}

const DYNAMIC = Symbol("dynamic");
const TOML = Symbol("toml");

function configFromValue(path: string, value: unknown): FoundConfig {
  if (value === DYNAMIC) return { kind: "invalid", path, reason: "dynamic" };
  if (value === TOML) return { kind: "invalid", path, reason: "toml" };
  if (typeof value === "string") return { kind: "invalid", path, reason: "shared-config" };
  if (!isConfigRecord(value)) return { kind: "invalid", path, reason: "unreadable" };
  return { kind: "config", path, config: value };
}

function applyOverrides(config: ConfigRecord, path: string): ConfigRecord {
  let merged: ConfigRecord = config;
  const overrides = Array.isArray(config.overrides) ? config.overrides : [];
  for (const override of overrides) {
    if (!isConfigRecord(override) || !isConfigRecord(override.options)) continue;
    const files = globList(override.files);
    const excluded = globList(override.excludeFiles);
    if (!files.some((glob) => matchesGlob(path, glob)) || excluded.some((glob) => matchesGlob(path, glob))) continue;
    merged = { ...merged, ...override.options };
  }
  return merged;
}

function globList(value: unknown): readonly string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function formatOptions(config: ConfigRecord): Record<string, boolean | number | string> {
  const options: Record<string, boolean | number | string> = {};
  for (const [key, value] of Object.entries(config)) {
    if (!FORMAT_OPTIONS.has(key) || key === "parser") continue;
    if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") options[key] = value;
  }
  return options;
}

function relativeTo(directory: string, path: string): string {
  return directory === "" ? path : path.slice(directory.length + 1);
}

export function prettierConfigProblemMessage(
  configPath: string,
  reason: PrettierConfigProblem,
  copy: ToolingCopy
): string {
  switch (reason) {
    case "dynamic":
      return formatMessage(copy.configNotObject, { path: configPath });
    case "shared-config":
      return formatMessage(copy.configShared, { path: configPath });
    case "toml":
      return formatMessage(copy.configToml, { path: configPath });
    case "unreadable":
      return formatMessage(copy.configInvalid, { path: configPath });
  }
}
