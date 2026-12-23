/**
 * Lints one file with ESLint's Linter and the editor's default rule set: the recommended core
 * rules as warnings, without the ones TypeScript itself checks in TypeScript files (as
 * typescript-eslint's `eslint-recommended` turns off), then the project's own core-rule settings.
 * Kept apart from the worker so tests can run it with the same Linter.
 */
import type { EslintRuleSetting } from "@/projects/_utils/project-eslint-config.ts";
import type { EslintLintMessage } from "@/projects/_utils/project-eslint-markers.ts";
import type { EslintWorkerRequest } from "@/projects/_utils/project-eslint-protocol.ts";

export interface EslintLinter {
  verify(text: string, config: readonly object[], options: { readonly filename: string }): readonly EslintLintMessage[];
}

export interface EslintLintInput {
  readonly globals: Readonly<Record<string, "readonly" | "writable" | boolean>>;
  readonly linter: EslintLinter;
  readonly recommended: Readonly<Record<string, unknown>>;
  readonly request: Omit<EslintWorkerRequest, "id">;
  /** `@typescript-eslint/parser`; required for TypeScript files. */
  readonly typescriptParser?: object | undefined;
}

export interface EslintLintOutput {
  /** Project rule settings ESLint does not know, left out. */
  readonly ignoredRules: readonly string[];
  readonly messages: readonly EslintLintMessage[];
}

/** Rules TypeScript's own checks cover; core `no-unused-vars` also misreads enum members and overloads. */
export const RULES_OFF_FOR_TYPESCRIPT = [
  "constructor-super",
  "getter-return",
  "no-class-assign",
  "no-const-assign",
  "no-dupe-args",
  "no-dupe-class-members",
  "no-dupe-keys",
  "no-func-assign",
  "no-import-assign",
  "no-new-native-nonconstructor",
  "no-obj-calls",
  "no-redeclare",
  "no-setter-return",
  "no-this-before-super",
  "no-undef",
  "no-unreachable",
  "no-unsafe-negation",
  "no-unused-vars",
  "no-with"
] as const;

/** ESLint lints only files a config names by extension; a catch-all pattern does not count. */
const LINTED_FILES = "**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}";
const UNKNOWN_RULE = /Key "rules": Key "([^"]+)"/u;
const MAX_RULE_RETRIES = 20;

export function defaultEslintRules(
  recommended: Readonly<Record<string, unknown>>,
  language: EslintWorkerRequest["language"]
): Record<string, EslintRuleSetting> {
  const rules: Record<string, EslintRuleSetting> = {};
  for (const name of Object.keys(recommended)) rules[name] = ["warn"];
  if (language === "typescript") for (const name of RULES_OFF_FOR_TYPESCRIPT) rules[name] = ["off"];
  return rules;
}

export function lintWithDefaults(input: EslintLintInput): EslintLintOutput {
  const { request } = input;
  const rules: Record<string, EslintRuleSetting> = {
    ...defaultEslintRules(input.recommended, request.language),
    ...request.rules
  };
  const ignoredRules: string[] = [];
  const parserOptions = { ecmaFeatures: { jsx: request.jsx } };
  const languageOptions = {
    ecmaVersion: "latest",
    globals: input.globals,
    parserOptions,
    sourceType: request.sourceType,
    ...(request.language === "typescript" ? { parser: input.typescriptParser } : {})
  };
  // ESLint matches the config to the file by name; the file's own extension keeps parsing right.
  const filename = request.path.split("/").at(-1) ?? "file.js";
  for (let attempt = 0; ; attempt += 1) {
    try {
      const messages = input.linter.verify(
        request.text,
        [{ files: [LINTED_FILES], languageOptions, linterOptions: { reportUnusedDisableDirectives: "off" }, rules }],
        { filename }
      );
      // A file that does not parse already shows the language service's syntax errors.
      return { ignoredRules, messages: messages.filter((message) => message.fatal !== true) };
    } catch (error) {
      const unknown = error instanceof Error ? UNKNOWN_RULE.exec(error.message)?.[1] : undefined;
      if (unknown === undefined || !(unknown in rules) || attempt >= MAX_RULE_RETRIES) throw error;
      delete rules[unknown];
      ignoredRules.push(unknown);
    }
  }
}
