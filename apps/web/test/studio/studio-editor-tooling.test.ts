import assert from "node:assert/strict";

import js from "@eslint/js";
import typescriptParser from "@typescript-eslint/parser";
import { Linter } from "eslint-linter-browserify";
import globals from "globals";
import * as prettierBabel from "prettier/plugins/babel";
import * as prettierEstree from "prettier/plugins/estree";
import * as prettierPostcss from "prettier/plugins/postcss";
import * as prettierTypescript from "prettier/plugins/typescript";
import { format } from "prettier/standalone";

import {
  exportedConfigObjects,
  exportedObjectLiteral,
  isIgnoredByRules,
  matchesGlob,
  parseFlatYaml,
  parseRelaxedJson
} from "../../src/projects/_utils/project-config-text.ts";
import { coreRules, resolveEslintSetup } from "../../src/projects/_utils/project-eslint-config.ts";
import { lintWithDefaults, RULES_OFF_FOR_TYPESCRIPT } from "../../src/projects/_utils/project-eslint-lint.ts";
import type { EslintLinter } from "../../src/projects/_utils/project-eslint-lint.ts";
import {
  applyFixes,
  disableNextLineEdit,
  eslintMarker,
  fixEdit,
  MARKER_SEVERITY_ERROR,
  MARKER_SEVERITY_WARNING,
  nonOverlappingFixes,
  positionAt
} from "../../src/projects/_utils/project-eslint-markers.ts";
import { prettierParserForPath, resolvePrettierConfig } from "../../src/projects/_utils/project-prettier-config.ts";

function project(files: Readonly<Record<string, string>>): (path: string) => string | undefined {
  return (path) => files[path];
}

// Static config shapes.
assert.deepEqual(
  parseRelaxedJson(`{ // comment\n  semi: false, 'singleQuote': true, "printWidth": 100, list: [1, 2,], }`),
  { list: [1, 2], printWidth: 100, semi: false, singleQuote: true }
);
assert.equal(parseRelaxedJson("{ semi: }"), undefined);
assert.equal(parseRelaxedJson("{} trailing"), undefined);
assert.deepEqual(
  exportedObjectLiteral(`/** @type {import("prettier").Config} */\nexport default { semi: false, tabWidth: 4 };\n`),
  { semi: false, tabWidth: 4 }
);
assert.deepEqual(exportedObjectLiteral(`module.exports = {\n  singleQuote: true, // keep\n};`), { singleQuote: true });
assert.deepEqual(exportedObjectLiteral(`const config = { semi: true };\nexport default config;`), { semi: true });
assert.deepEqual(
  exportedObjectLiteral(`const config: Config = { semi: true } satisfies Config;\nexport default config;`),
  { semi: true }
);
assert.equal(
  exportedObjectLiteral(`import base from "./base.js";\nexport default { ...base, semi: false };`),
  undefined
);
assert.equal(exportedObjectLiteral(`export default defineConfig({ semi: false });`), undefined);
assert.deepEqual(
  parseFlatYaml(`# comment\nsemi: false\nsingleQuote: true\ntabWidth: 4\nplugins:\n  - prettier-plugin-tailwindcss\n`),
  { plugins: ["prettier-plugin-tailwindcss"], semi: false, singleQuote: true, tabWidth: 4 }
);
assert.equal(parseFlatYaml(`overrides:\n  - files: "*.md"\n    options:\n      proseWrap: always\n`), undefined);

assert.equal(matchesGlob("src/deep/App.tsx", "*.tsx"), true);
assert.equal(matchesGlob("src/deep/App.tsx", "*.{ts,tsx}"), true);
assert.equal(matchesGlob("src/deep/App.tsx", "src/*.tsx"), false);
assert.equal(matchesGlob("src/deep/App.tsx", "src/**/*.tsx"), true);
assert.equal(matchesGlob("App.tsx", "**/*.tsx"), true);
assert.equal(matchesGlob("docs/a.md", "docs/**"), true);

assert.equal(isIgnoredByRules("dist/index.js", "dist/\n"), true);
assert.equal(isIgnoredByRules("src/dist", "dist/\n"), false);
assert.equal(isIgnoredByRules("packages/a/dist/x.js", "dist\n"), true);
assert.equal(isIgnoredByRules("src/generated/api.ts", "/src/generated\n"), true);
assert.equal(isIgnoredByRules("other/src/generated/api.ts", "/src/generated\n"), false);
assert.equal(isIgnoredByRules("debug.log", "*.log\n!keep.log\n"), true);
assert.equal(isIgnoredByRules("keep.log", "*.log\n!keep.log\n"), false);
assert.equal(isIgnoredByRules("src/App.tsx", "# only comments\n\n"), false);

// Prettier config resolution.
assert.equal(prettierParserForPath("src/App.tsx"), "typescript");
assert.equal(prettierParserForPath("src/main.js"), "babel");
assert.equal(prettierParserForPath("package.json"), "json-stringify");
assert.equal(prettierParserForPath("tsconfig.json"), "json");
assert.equal(prettierParserForPath("src/App.vue"), "vue");
assert.equal(prettierParserForPath("styles/site.scss"), "scss");
assert.equal(prettierParserForPath("schema.graphql"), "graphql");
assert.equal(prettierParserForPath("README.md"), "markdown");
assert.equal(prettierParserForPath("ci.yml"), "yaml");
assert.equal(prettierParserForPath("src/App.svelte"), undefined);
assert.equal(prettierParserForPath("Dockerfile"), undefined);

assert.deepEqual(resolvePrettierConfig("src/App.tsx", project({})), {
  configPath: undefined,
  kind: "ready",
  options: { parser: "typescript" }
});
assert.deepEqual(resolvePrettierConfig("src/App.svelte", project({})), { kind: "unsupported-file" });
assert.deepEqual(
  resolvePrettierConfig(
    "src/App.tsx",
    project({ ".prettierrc": `{ "semi": false, "plugins": ["prettier-plugin-tailwindcss"], "unknown": 1 }` })
  ),
  { configPath: ".prettierrc", kind: "ready", options: { parser: "typescript", semi: false } }
);
assert.deepEqual(
  resolvePrettierConfig("src/App.tsx", project({ ".prettierrc": "semi: false\nsingleQuote: true\n" })).kind === "ready",
  true
);
assert.deepEqual(
  resolvePrettierConfig(
    "src/App.tsx",
    project({
      "package.json": `{ "name": "app", "prettier": { "tabWidth": 4 } }`,
      ".prettierrc.json": `{ "tabWidth": 8 }`
    })
  ),
  { configPath: "package.json", kind: "ready", options: { parser: "typescript", tabWidth: 4 } },
  "package.json comes first in a directory, as Prettier searches"
);
assert.deepEqual(
  resolvePrettierConfig(
    "src/App.tsx",
    project({ "package.json": `{ "name": "app" }`, ".prettierrc.json": `{ "tabWidth": 8 }` })
  ),
  { configPath: ".prettierrc.json", kind: "ready", options: { parser: "typescript", tabWidth: 8 } },
  "package.json without a prettier key is skipped"
);
assert.deepEqual(
  resolvePrettierConfig(
    "packages/ui/src/Button.tsx",
    project({ ".prettierrc": `{ "semi": true }`, "packages/ui/.prettierrc.json": `{ "semi": false }` })
  ),
  { configPath: "packages/ui/.prettierrc.json", kind: "ready", options: { parser: "typescript", semi: false } },
  "the nearest directory's config wins"
);
const withOverrides = project({
  ".prettierrc.json": JSON.stringify({
    overrides: [
      { files: "*.md", options: { proseWrap: "always" } },
      { files: ["legacy/**"], excludeFiles: "legacy/keep.js", options: { semi: false, parser: "babel" } }
    ],
    printWidth: 100
  })
});
assert.deepEqual(resolvePrettierConfig("docs/guide.md", withOverrides), {
  configPath: ".prettierrc.json",
  kind: "ready",
  options: { parser: "markdown", printWidth: 100, proseWrap: "always" }
});
assert.deepEqual(resolvePrettierConfig("legacy/old.js", withOverrides), {
  configPath: ".prettierrc.json",
  kind: "ready",
  options: { parser: "babel", printWidth: 100, semi: false }
});
assert.deepEqual(resolvePrettierConfig("legacy/keep.js", withOverrides), {
  configPath: ".prettierrc.json",
  kind: "ready",
  options: { parser: "babel", printWidth: 100 }
});
assert.deepEqual(
  resolvePrettierConfig("src/App.tsx", project({ "prettier.config.mjs": `export default { singleQuote: true };` })),
  { configPath: "prettier.config.mjs", kind: "ready", options: { parser: "typescript", singleQuote: true } }
);
assert.deepEqual(
  resolvePrettierConfig(
    "src/App.tsx",
    project({ "prettier.config.js": `import base from "@acme/prettier";\nexport default { ...base };` })
  ),
  { configPath: "prettier.config.js", kind: "invalid-config", reason: "dynamic" }
);
assert.deepEqual(
  resolvePrettierConfig("src/App.tsx", project({ "package.json": `{ "prettier": "@acme/prettier-config" }` })),
  { configPath: "package.json", kind: "invalid-config", reason: "shared-config" }
);
assert.deepEqual(resolvePrettierConfig("src/App.tsx", project({ ".prettierrc.toml": `semi = false` })), {
  configPath: ".prettierrc.toml",
  kind: "invalid-config",
  reason: "toml"
});
assert.deepEqual(resolvePrettierConfig("src/App.tsx", project({ ".prettierrc.json": `{ semi: ` })), {
  configPath: ".prettierrc.json",
  kind: "invalid-config",
  reason: "unreadable"
});
assert.deepEqual(resolvePrettierConfig("src/generated/api.ts", project({ ".prettierignore": "src/generated/\n" })), {
  ignorePath: ".prettierignore",
  kind: "ignored"
});
assert.deepEqual(resolvePrettierConfig("dist/main.js", project({ ".gitignore": "dist\n" })), {
  ignorePath: ".gitignore",
  kind: "ignored"
});
assert.deepEqual(resolvePrettierConfig("node_modules/pkg/index.js", project({})), {
  ignorePath: ".prettierignore",
  kind: "ignored"
});

// The resolved options are ones Prettier's browser build accepts.
const prettierPlugins = [prettierBabel, prettierEstree, prettierTypescript, prettierPostcss];
const tsxOptions = resolvePrettierConfig(
  "src/App.tsx",
  project({ ".prettierrc": `{ "semi": false, "singleQuote": true }` })
);
assert.equal(tsxOptions.kind, "ready");
if (tsxOptions.kind === "ready") {
  const formatted = await format(
    `const greeting:string = "hi";;\nexport function App(){return <p className="a">{greeting}</p>}\n`,
    { ...tsxOptions.options, filepath: "src/App.tsx", plugins: prettierPlugins }
  );
  assert.equal(
    formatted,
    `const greeting: string = 'hi'\nexport function App() {\n  return <p className="a">{greeting}</p>\n}\n`
  );
}
const cssOptions = resolvePrettierConfig("src/site.css", project({}));
if (cssOptions.kind === "ready")
  assert.equal(
    await format("a{color:red}", { ...cssOptions.options, plugins: prettierPlugins }),
    "a {\n  color: red;\n}\n"
  );
await assert.rejects(format("const = ;", { parser: "babel", plugins: prettierPlugins }), (error: unknown) => {
  assert.ok(typeof error === "object" && error !== null && "loc" in error, "Prettier reports where parsing stopped");
  return true;
});

// ESLint setup resolution.
assert.deepEqual(
  resolveEslintSetup("src/App.tsx", project({ "package.json": `{ "dependencies": { "react": "19" } }` })),
  { kind: "off", reason: "no-eslint" }
);
assert.deepEqual(resolveEslintSetup("README.md", project({ "eslint.config.js": "export default [];" })), {
  kind: "off",
  reason: "unsupported-file"
});
assert.deepEqual(resolveEslintSetup("dist/main.js", project({ "eslint.config.js": "export default [];" })), {
  kind: "off",
  reason: "ignored"
});
assert.deepEqual(
  resolveEslintSetup(
    "src/legacy.js",
    project({ "eslint.config.js": "export default [];", ".eslintignore": "src/legacy.js\n" })
  ),
  { kind: "off", reason: "ignored" }
);
assert.deepEqual(
  resolveEslintSetup(
    "src/App.tsx",
    project({ "eslint.config.js": `import js from "@eslint/js";\nexport default [js.configs.recommended];` })
  ),
  { configPath: "eslint.config.js", jsx: true, kind: "on", language: "typescript", rules: {}, sourceType: "module" }
);
assert.deepEqual(
  resolveEslintSetup("src/util.ts", project({ "package.json": `{ "devDependencies": { "eslint": "^9" } }` })),
  { configPath: undefined, jsx: false, kind: "on", language: "typescript", rules: {}, sourceType: "module" }
);
assert.deepEqual(
  resolveEslintSetup(
    "scripts/build.cjs",
    project({
      ".eslintrc.json": JSON.stringify({
        ignorePatterns: ["generated/"],
        overrides: [{ files: ["scripts/**"], rules: { "no-console": "off" } }],
        rules: {
          "no-console": 1,
          "no-var": ["error"],
          "react/jsx-key": "error",
          eqeqeq: [2, "smart"],
          "no-debugger": "bogus"
        }
      })
    })
  ),
  {
    configPath: ".eslintrc.json",
    jsx: true,
    kind: "on",
    language: "javascript",
    rules: { eqeqeq: ["error", "smart"], "no-console": ["off"], "no-var": ["error"] },
    sourceType: "commonjs"
  }
);
assert.deepEqual(
  resolveEslintSetup(
    "generated/a.js",
    project({ ".eslintrc.json": JSON.stringify({ ignorePatterns: ["generated/"] }) })
  ),
  { kind: "off", reason: "ignored" }
);
assert.deepEqual(
  resolveEslintSetup(
    "src/a.js",
    project({ "package.json": JSON.stringify({ eslintConfig: { rules: { semi: "warn" } } }) })
  ),
  {
    configPath: "package.json",
    jsx: true,
    kind: "on",
    language: "javascript",
    rules: { semi: ["warn"] },
    sourceType: "module"
  }
);
const flatConfigSource = `import js from "@eslint/js";
import tseslint from "typescript-eslint";
// "rules" in a comment: { "no-alert": "error" }
export default tseslint.config(
  { ignores: ["generated/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  { files: ["**/*.{ts,tsx}"], rules: { "no-console": "warn", "@typescript-eslint/no-explicit-any": "off", eqeqeq: ["error", "always"] } },
  { files: ["scripts/**"], languageOptions: { sourceType: "commonjs" }, rules: { "no-console": "off" } },
  { rules: { "prefer-const": "error" } },
);
`;
assert.deepEqual(exportedConfigObjects(flatConfigSource)?.length, 4);
assert.deepEqual(exportedConfigObjects(`export default [{ rules: { semi: "warn" } }];`), [{ rules: { semi: "warn" } }]);
assert.deepEqual(
  exportedConfigObjects(`export default defineConfig([globalIgnores(["dist"]), { files: ["**/*.js"], rules: {} }]);`),
  [{ files: ["**/*.js"], rules: {} }]
);
assert.equal(exportedConfigObjects(`console.log("no export");`), undefined);
assert.deepEqual(resolveEslintSetup("src/App.tsx", project({ "eslint.config.mjs": flatConfigSource })), {
  configPath: "eslint.config.mjs",
  jsx: true,
  kind: "on",
  language: "typescript",
  rules: { eqeqeq: ["error", "always"], "no-console": ["warn"], "prefer-const": ["error"] },
  sourceType: "module"
});
assert.deepEqual(resolveEslintSetup("scripts/run.js", project({ "eslint.config.mjs": flatConfigSource })), {
  configPath: "eslint.config.mjs",
  jsx: true,
  kind: "on",
  language: "javascript",
  rules: { "no-console": ["off"], "prefer-const": ["error"] },
  sourceType: "commonjs"
});
assert.deepEqual(resolveEslintSetup("generated/api.js", project({ "eslint.config.mjs": flatConfigSource })), {
  kind: "off",
  reason: "ignored"
});
assert.deepEqual(coreRules({ "no-alert": 0, "plugin/rule": 2, quotes: ["warn", "single"] }), {
  "no-alert": ["off"],
  quotes: ["warn", "single"]
});

// ESLint messages become markers and edits.
const lintSource = "let unused = 1;\nvar value = 2\n";
assert.deepEqual(positionAt(lintSource, 0), { column: 1, lineNumber: 1 });
assert.deepEqual(positionAt(lintSource, 16), { column: 1, lineNumber: 2 });
assert.deepEqual(positionAt(lintSource, lintSource.length), { column: 1, lineNumber: 3 });
assert.deepEqual(
  eslintMarker(
    {
      column: 5,
      endColumn: 11,
      endLine: 1,
      line: 1,
      message: "'unused' is assigned a value but never used.",
      ruleId: "no-unused-vars",
      severity: 1
    },
    lintSource
  ),
  {
    code: { target: "https://eslint.org/docs/latest/rules/no-unused-vars", value: "no-unused-vars" },
    endColumn: 11,
    endLineNumber: 1,
    message: "'unused' is assigned a value but never used.",
    severity: MARKER_SEVERITY_WARNING,
    source: "eslint",
    startColumn: 5,
    startLineNumber: 1
  }
);
assert.deepEqual(
  eslintMarker({ column: 5, line: 2, message: "point", ruleId: "react/jsx-key", severity: 2 }, lintSource),
  {
    code: { value: "react/jsx-key" },
    endColumn: 10,
    endLineNumber: 2,
    message: "point",
    severity: MARKER_SEVERITY_ERROR,
    source: "eslint",
    startColumn: 5,
    startLineNumber: 2
  },
  "a point marks the word there; plugin rules have no documentation link"
);
assert.deepEqual(fixEdit(lintSource, { range: [16, 19], text: "let" }), {
  range: { endColumn: 4, endLineNumber: 2, startColumn: 1, startLineNumber: 2 },
  text: "let"
});
assert.equal(
  applyFixes("abcdef", [
    { range: [3, 4], text: "D" },
    { range: [0, 2], text: "AB" },
    { range: [1, 3], text: "overlap" }
  ]),
  "ABcDef"
);
assert.equal(
  nonOverlappingFixes([
    { range: [1, 3], text: "x" },
    { range: [2, 4], text: "y" }
  ]).length,
  1
);
assert.deepEqual(disableNextLineEdit("function f() {\n    debugger;\n}\n", 2, "no-debugger"), {
  range: { endColumn: 1, endLineNumber: 2, startColumn: 1, startLineNumber: 2 },
  text: "    // eslint-disable-next-line no-debugger\n"
});

// The worker's lint: recommended rules as warnings, TypeScript's own checks left to TypeScript.
const linter = new Linter() as unknown as EslintLinter;
const lintGlobals = { ...globals.browser, ...globals.node };
function lint(
  path: string,
  text: string,
  rules: Readonly<Record<string, readonly ["error" | "off" | "warn", ...unknown[]]>> = {}
) {
  const setup = resolveEslintSetup(path, project({ "eslint.config.js": "export default [];" }));
  assert.equal(setup.kind, "on");
  if (setup.kind !== "on") throw new Error("unreachable");
  return lintWithDefaults({
    globals: lintGlobals,
    linter,
    recommended: js.configs.recommended.rules,
    request: {
      jsx: setup.jsx,
      language: setup.language,
      path,
      rules: { ...setup.rules, ...rules },
      sourceType: setup.sourceType,
      text
    },
    typescriptParser
  });
}
const jsResult = lint(
  "src/main.jsx",
  `const unused = 1;\ndebugger;\nwindow.alert(<App />);\nundefinedName();\nfunction App() { return null; }\n`
);
assert.deepEqual(
  jsResult.messages.map((message) => [message.ruleId, message.severity, message.line]),
  [
    ["no-unused-vars", 1, 1],
    ["no-debugger", 1, 2],
    ["no-undef", 1, 4]
  ]
);
const tsResult = lint(
  "src/App.tsx",
  `enum Mode { On }\ninterface Props { mode: Mode }\nexport function App(props: Props) { debugger; return <p>{props.mode === Mode.On ? missing : null}</p>; }\n`
);
assert.deepEqual(
  tsResult.messages.map((message) => message.ruleId),
  ["no-debugger"],
  "TypeScript files skip no-undef and no-unused-vars"
);
assert.ok(RULES_OFF_FOR_TYPESCRIPT.includes("no-undef"));
const projectRules = lint("src/a.js", "var a = 1;\nconsole.log(a);\n", {
  "made-up-rule": ["error"],
  "no-console": ["error"],
  "no-var": ["warn"]
});
assert.deepEqual(projectRules.ignoredRules, ["made-up-rule"]);
assert.deepEqual(
  projectRules.messages.map((message) => [message.ruleId, message.severity]),
  [
    ["no-var", 1],
    ["no-console", 2]
  ]
);
assert.deepEqual(projectRules.messages[0]?.fix, { range: [0, 10], text: "let a = 1;" });
assert.deepEqual(
  lint("src/broken.ts", "const = ;\n").messages,
  [],
  "a parse error is the language service's to report"
);

console.log("studio editor tooling ok");
