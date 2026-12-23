/**
 * Whether and how the editor lints a project file. The editor runs ESLint's Linter in a worker on
 * the app's origin, where project code must not run, so it cannot load the project's own config
 * module or its plugins: a project that uses ESLint (a config file or the dependency) is linted
 * with the recommended core rules, plus the core-rule settings and ignores its config states
 * literally (`.eslintrc*`, package.json `eslintConfig`, and the object-literal entries of
 * `eslint.config.*`; imported configs and plugins are left out).
 */
import {
  exportedConfigObjects,
  exportedObjectLiteral,
  isConfigRecord,
  isIgnoredByRules,
  matchesGlob,
  parseFlatYaml,
  parseRelaxedJson
} from "@/projects/_utils/project-config-text.ts";
import type { ConfigRecord } from "@/projects/_utils/project-config-text.ts";
import type { ReadProjectText } from "@/projects/_utils/project-prettier-config.ts";

export type EslintRuleLevel = "error" | "off" | "warn";
/** A rule's level and its options, as ESLint configs write them. */
export type EslintRuleSetting = readonly [EslintRuleLevel, ...unknown[]];

export type EslintFileLanguage = "javascript" | "typescript";

export type EslintSetup =
  | { readonly kind: "off"; readonly reason: "no-eslint" | "ignored" | "unsupported-file" }
  | {
      readonly kind: "on";
      /** The project's config file; undefined when only the dependency says the project uses ESLint. */
      readonly configPath: string | undefined;
      readonly jsx: boolean;
      readonly language: EslintFileLanguage;
      /** Core-rule settings the project's static config adds over the defaults. */
      readonly rules: Readonly<Record<string, EslintRuleSetting>>;
      readonly sourceType: "commonjs" | "module";
    };

const FLAT_CONFIG_FILES = [
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.cjs",
  "eslint.config.ts",
  "eslint.config.mts",
  "eslint.config.cts"
] as const;
const LEGACY_CONFIG_FILES = [
  ".eslintrc.js",
  ".eslintrc.cjs",
  ".eslintrc.yaml",
  ".eslintrc.yml",
  ".eslintrc.json",
  ".eslintrc"
] as const;
/** What ESLint and the usual build tools leave out of linting. */
const DEFAULT_IGNORES =
  "node_modules/\n.git/\ndist/\nbuild/\ncoverage/\n.next/\n.nuxt/\n.output/\n.svelte-kit/\n*.min.js\n";
const LANGUAGE_BY_EXTENSION: Readonly<Record<string, EslintFileLanguage>> = {
  cjs: "javascript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  mts: "typescript",
  ts: "typescript",
  tsx: "typescript"
};
const LEVEL_BY_SEVERITY: Readonly<Record<string, EslintRuleLevel>> = {
  "0": "off",
  "1": "warn",
  "2": "error",
  error: "error",
  off: "off",
  warn: "warn"
};

export function eslintLanguageForPath(path: string): EslintFileLanguage | undefined {
  const extension = path.split("/").at(-1)?.split(".").at(-1)?.toLowerCase();
  return extension === undefined ? undefined : LANGUAGE_BY_EXTENSION[extension];
}

export function resolveEslintSetup(path: string, readText: ReadProjectText): EslintSetup {
  const language = eslintLanguageForPath(path);
  if (language === undefined) return { kind: "off", reason: "unsupported-file" };
  const config = projectEslintConfig(readText);
  if (config === undefined) return { kind: "off", reason: "no-eslint" };
  const ignoreRules = [DEFAULT_IGNORES, readText(".eslintignore") ?? "", ...config.ignores].join("\n");
  if (isIgnoredByRules(path, ignoreRules)) return { kind: "off", reason: "ignored" };
  const extension = path.split(".").at(-1)?.toLowerCase();
  return {
    configPath: config.path,
    jsx: extension !== "ts" && extension !== "mts" && extension !== "cts",
    kind: "on",
    language,
    rules: rulesFor(path, config.entries),
    sourceType:
      extension === "cjs" ||
      extension === "cts" ||
      config.entries.some((entry) => entry.script && appliesTo(entry, path))
        ? "commonjs"
        : "module"
  };
}

/** A config's rule settings for the files it names; no files means every file. */
interface EslintConfigEntry {
  readonly files: readonly string[];
  readonly rules: unknown;
  /** Whether it parses files as scripts (CommonJS). */
  readonly script: boolean;
}

interface ProjectEslintConfig {
  readonly entries: readonly EslintConfigEntry[];
  readonly ignores: readonly string[];
  readonly path: string | undefined;
}

function projectEslintConfig(readText: ReadProjectText): ProjectEslintConfig | undefined {
  for (const name of FLAT_CONFIG_FILES) {
    const source = readText(name);
    if (source === undefined) continue;
    return flatConfig(name, exportedConfigObjects(source) ?? []);
  }
  for (const name of LEGACY_CONFIG_FILES) {
    const source = readText(name);
    if (source === undefined) continue;
    return legacyConfig(name, legacyConfigRecord(name, source) ?? {});
  }
  const manifest = parseRelaxedJson(readText("package.json") ?? "");
  if (!isConfigRecord(manifest)) return undefined;
  if (isConfigRecord(manifest.eslintConfig)) return legacyConfig("package.json", manifest.eslintConfig);
  const declared = ["dependencies", "devDependencies"].some((field) => {
    const dependencies = manifest[field];
    return isConfigRecord(dependencies) && "eslint" in dependencies;
  });
  return declared ? { entries: [], ignores: [], path: undefined } : undefined;
}

/** A flat config's literal entries; one holding nothing but `ignores` (and a name) ignores files everywhere. */
function flatConfig(path: string, objects: readonly ConfigRecord[]): ProjectEslintConfig {
  const ignores: string[] = [];
  const entries: EslintConfigEntry[] = [];
  for (const object of objects) {
    if (Object.keys(object).every((key) => key === "ignores" || key === "name")) {
      ignores.push(...stringList(object.ignores));
      continue;
    }
    entries.push({ files: stringList(object.files), rules: object.rules, script: declaresScript(object) });
  }
  return { entries, ignores, path };
}

function legacyConfig(path: string, record: ConfigRecord): ProjectEslintConfig {
  const overrides = (Array.isArray(record.overrides) ? record.overrides : [])
    .filter(isConfigRecord)
    .flatMap((override) => {
      const files = stringList(override.files);
      return files.length === 0 ? [] : [{ files, rules: override.rules, script: declaresScript(override) }];
    });
  return {
    entries: [{ files: [], rules: record.rules, script: declaresScript(record) }, ...overrides],
    ignores: stringList(record.ignorePatterns),
    path
  };
}

function legacyConfigRecord(name: string, source: string): ConfigRecord | undefined {
  if (name.endsWith(".js") || name.endsWith(".cjs")) return exportedObjectLiteral(source);
  if (name.endsWith(".yaml") || name.endsWith(".yml")) return parseFlatYaml(source);
  const parsed = parseRelaxedJson(source);
  return isConfigRecord(parsed) ? parsed : parseFlatYaml(source);
}

/** The core-rule settings of every entry that applies to the file, later entries winning. */
function rulesFor(path: string, entries: readonly EslintConfigEntry[]): Record<string, EslintRuleSetting> {
  const rules: Record<string, EslintRuleSetting> = {};
  for (const entry of entries) {
    if (appliesTo(entry, path)) Object.assign(rules, coreRules(entry.rules));
  }
  return rules;
}

function appliesTo(entry: EslintConfigEntry, path: string): boolean {
  return entry.files.length === 0 || entry.files.some((glob) => matchesGlob(path, glob));
}

/** Settings of ESLint's own rules; a plugin's rules (`plugin/rule`) need the plugin, which is not loaded. */
export function coreRules(value: unknown): Record<string, EslintRuleSetting> {
  if (!isConfigRecord(value)) return {};
  const rules: Record<string, EslintRuleSetting> = {};
  for (const [name, setting] of Object.entries(value)) {
    if (name.includes("/")) continue;
    const [severity, ...options] = Array.isArray(setting) ? setting : [setting];
    const level = LEVEL_BY_SEVERITY[String(severity)];
    if (level !== undefined) rules[name] = [level, ...options];
  }
  return rules;
}

function declaresScript(record: ConfigRecord): boolean {
  return [record.parserOptions, record.languageOptions].some(
    (options) => isConfigRecord(options) && (options.sourceType === "script" || options.sourceType === "commonjs")
  );
}

function stringList(value: unknown): readonly string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
