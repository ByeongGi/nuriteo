import assert from "node:assert/strict";
import fs from "node:fs";

import { editorLanguageForPath, editorLanguageLabel } from "../../src/projects/_utils/project-editor-language.ts";
import {
  DEFAULT_EDITOR_SETTINGS,
  parseEditorFontSize,
  parseEditorSettings
} from "../../src/projects/_utils/project-editor-settings.ts";
import {
  DEPENDENCY_DECLARATION_LIMIT,
  PROJECT_TYPESCRIPT_MODEL_LIMIT,
  selectTypeScriptModelPaths
} from "../../src/projects/_utils/project-typescript-models.ts";
import { jsonDeclaration, jsonDeclarationPath } from "../../src/projects/_utils/project-json-declarations.ts";
import {
  packageNamesFromManifest,
  projectTypeScriptOptionsFromWorkspace,
  resolveModulePaths,
  stripJsonComments
} from "../../src/projects/_utils/project-typescript-options.ts";
import { localizeSource } from "../i18n/localized-source.ts";

assert.equal(editorLanguageForPath("src/App.tsx"), "typescript");
assert.equal(editorLanguageForPath("src/main.mts"), "typescript");
assert.equal(editorLanguageForPath("src/App.vue"), "vue");
assert.equal(editorLanguageForPath("src/App.svelte"), "svelte");
assert.equal(editorLanguageForPath("src/pages/index.astro"), "astro");
assert.equal(editorLanguageForPath(".eslintrc"), "json");
assert.equal(editorLanguageForPath("config/.prettierrc"), "json");
assert.equal(editorLanguageForPath("schema.graphql"), "graphql");
assert.equal(editorLanguageForPath("docs/guide.mdx"), "mdx");
assert.equal(editorLanguageForPath("pnpm-lock.yaml"), "yaml");
assert.equal(editorLanguageForPath(".env.local"), "ini");
assert.equal(editorLanguageForPath(".editorconfig"), "ini");
assert.equal(editorLanguageForPath("Dockerfile"), "plaintext");
assert.equal(editorLanguageForPath("scripts/build.py"), "plaintext");
assert.equal(editorLanguageForPath("src/main.rs"), "plaintext");
assert.equal(editorLanguageForPath("native/addon.go"), "plaintext");
assert.equal(editorLanguageLabel("src/App.vue"), "Vue");
assert.equal(editorLanguageLabel("src/pages/index.astro"), "Astro");
assert.equal(editorLanguageLabel("src/App.tsx"), "TypeScript");
assert.equal(editorLanguageLabel(".env.production"), "환경 변수");
assert.equal(editorLanguageLabel("Dockerfile"), "텍스트");

const projectFiles = Array.from({ length: PROJECT_TYPESCRIPT_MODEL_LIMIT + 1 }, (_, index) => ({
  kind: "text" as const,
  path: `src/file-${String(index).padStart(4, "0")}.ts`
}));
const selectedModels = selectTypeScriptModelPaths({
  files: [
    ...projectFiles,
    { kind: "text", path: "src/open-me.ts" },
    { kind: "text", path: "node_modules/left-pad/index.d.ts" },
    { kind: "text", path: "node_modules/@types/react/index.d.ts" },
    { kind: "text", path: "node_modules/@types/react/jsx-runtime.d.ts" },
    { kind: "text", path: "node_modules/.pnpm/@types+react@18/node_modules/@types/react/index.d.ts" },
    { kind: "text", path: "node_modules/lodash/index.d.ts" },
    { kind: "text", path: "main.py" },
    { kind: "text", path: "Dockerfile" },
    { kind: "binary", path: "src/logo.png" }
  ],
  packageNames: new Set(["react"]),
  priorityPaths: ["src/open-me.ts"]
});
assert.equal(selectedModels[0], "src/open-me.ts");
assert.equal(selectedModels.includes("node_modules/@types/react/index.d.ts"), true);
assert.equal(selectedModels.includes("node_modules/@types/react/jsx-runtime.d.ts"), true);
assert.equal(selectedModels.includes("node_modules/left-pad/index.d.ts"), false);
assert.equal(selectedModels.includes("node_modules/lodash/index.d.ts"), false);
assert.equal(selectedModels.includes("node_modules/.pnpm/@types+react@18/node_modules/@types/react/index.d.ts"), false);
assert.equal(selectedModels.includes("main.py"), false);
assert.equal(selectedModels.includes("Dockerfile"), false);
assert.equal(selectedModels.filter((path) => !path.includes("node_modules")).length, PROJECT_TYPESCRIPT_MODEL_LIMIT);
assert.ok(selectedModels.filter((path) => path.includes("node_modules")).length <= DEPENDENCY_DECLARATION_LIMIT);

assert.deepEqual(
  packageNamesFromManifest(
    JSON.stringify({
      dependencies: { react: "19.0.0", "@types/react": "19.0.0" },
      devDependencies: { vite: "6.0.0" }
    })
  ),
  ["react", "vite"]
);

const typescriptOptions = projectTypeScriptOptionsFromWorkspace((path) => {
  if (path === "tsconfig.json") {
    return `{
      // Vite 프로젝트 설정
      "extends": "./tsconfig.base.json",
      "compilerOptions": {
        "jsx": "react-jsx",
        "paths": { "@/*": ["src/*"] },
        "baseUrl": ".",
      }
    }`;
  }
  if (path === "tsconfig.base.json") {
    return `{
      "compilerOptions": {
        "strict": true,
        "target": "ES2022",
        "module": "ESNext",
        "lib": ["ES2022", "DOM", "DOM.Iterable"]
      }
    }`;
  }
  return undefined;
});
assert.equal(typescriptOptions.jsx, "react-jsx");
assert.equal(typescriptOptions.strict, true);
assert.equal(typescriptOptions.target, "esnext");
assert.equal(typescriptOptions.module, "esnext");
assert.deepEqual(typescriptOptions.lib, ["ES2022", "DOM", "DOM.Iterable"]);
assert.equal(typescriptOptions.baseUrl, ".");
assert.deepEqual(typescriptOptions.paths, { "@/*": ["src/*"] });

const ignoredPackageExtends = projectTypeScriptOptionsFromWorkspace((path) => {
  if (path === "tsconfig.json")
    return `{ "extends": "@tsconfig/vite/tsconfig.json", "compilerOptions": { "jsx": "react" } }`;
  return undefined;
});
assert.equal(ignoredPackageExtends.jsx, "react");
assert.equal(ignoredPackageExtends.strict, false);

// Vite's tsconfig.json only lists references; create-vue lists the Node config first.
const referenced = (files: Readonly<Record<string, unknown>>) =>
  projectTypeScriptOptionsFromWorkspace((path) =>
    files[path] === undefined ? undefined : JSON.stringify(files[path])
  );
const solution = { files: [], references: [{ path: "./tsconfig.node.json" }, { path: "./tsconfig.app.json" }] };
const nodeConfig = { compilerOptions: { lib: ["ES2023"], strict: false }, include: ["vite.config.*"] };
const appConfig = {
  compilerOptions: { jsx: "react-jsx", paths: { "@/*": ["./src/*"] }, strict: true },
  include: ["env.d.ts", "src/**/*"]
};
const appOptions = referenced({
  "tsconfig.json": solution,
  "tsconfig.node.json": nodeConfig,
  "tsconfig.app.json": appConfig
});
assert.deepEqual(
  [appOptions.strict, appOptions.jsx, appOptions.lib, appOptions.paths],
  [true, "react-jsx", undefined, { "@/*": ["./src/*"] }]
);
const ownSources = referenced({
  "tsconfig.json": {
    compilerOptions: { strict: false },
    include: ["src"],
    references: [{ path: "./tsconfig.app.json" }]
  },
  "tsconfig.app.json": appConfig
});
assert.equal(ownSources.strict, false, "a tsconfig.json with sources of its own keeps its own options");
assert.equal(
  referenced({ "tsconfig.json": { files: [], references: [{ path: "./packages/app" }, { path: "./missing.json" }] } })
    .strict,
  false
);

assert.equal(
  stripJsonComments(`{ "keep": "http://example.test", /* drop */ "ok": true }`),
  `{ "keep": "http://example.test",  "ok": true }`
);

assert.equal(parseEditorFontSize("14"), 14);
assert.equal(parseEditorFontSize("11"), DEFAULT_EDITOR_SETTINGS.fontSize);
assert.deepEqual(parseEditorSettings("not-json"), DEFAULT_EDITOR_SETTINGS);
assert.deepEqual(parseEditorSettings(JSON.stringify({ fontSize: 16, minimap: false, wordWrap: "on" })), {
  fontSize: 16,
  formatOnSave: false,
  lint: true,
  keybindings: "default",
  minimap: false,
  wordWrap: "on"
});
assert.deepEqual(parseEditorSettings(JSON.stringify({ formatOnSave: true, lint: false })), {
  ...DEFAULT_EDITOR_SETTINGS,
  formatOnSave: true,
  lint: false
});

const editorSource = fs.readFileSync(
  new URL("../../src/projects/_components/project-monaco-editor.tsx", import.meta.url),
  "utf8"
);
assert.match(editorSource, /stickyScroll: \{ enabled: !isCompact, maxLineCount: STICKY_SCROLL_MAX_LINES \}/u);
assert.match(editorSource, /definitions\/yaml\/register\.js/u);
assert.match(editorSource, /definitions\/graphql\/register\.js/u);
assert.match(editorSource, /definitions\/mdx\/register\.js/u);
assert.doesNotMatch(editorSource, /definitions\/(?:python|rust|go|java|php|ruby|dockerfile|cpp|csharp)\//u);

const chromeSource = localizeSource(
  fs.readFileSync(new URL("../../src/projects/studio/_components/studio-shell-chrome.tsx", import.meta.url), "utf8")
);
assert.match(chromeSource, /글자 크기/u);
assert.match(chromeSource, /줄바꿈/u);
assert.match(chromeSource, /미니맵/u);
assert.match(chromeSource, /저장 시 Prettier 서식/u);
assert.match(chromeSource, /ESLint 진단/u);
assert.match(chromeSource, /키 바인딩/u);
assert.match(chromeSource, /VS Code 테마 가져오기/u);

// tsconfig.json's aliases point into the project's folder, where the editor's models are.
const projectUrl = "file:///nuriteo/project%3A1/";
assert.deepEqual(resolveModulePaths({ baseUrl: undefined, paths: { "@/*": ["./*"] } }, projectUrl), {
  baseUrl: undefined,
  paths: { "@/*": [`${projectUrl}*`] }
});
assert.deepEqual(resolveModulePaths({ baseUrl: "src/", paths: { "~/*": ["*"] } }, projectUrl), {
  baseUrl: `${projectUrl}src/`,
  paths: { "~/*": [`${projectUrl}src/*`] }
});
assert.deepEqual(resolveModulePaths({ baseUrl: ".", paths: undefined }, projectUrl), {
  baseUrl: projectUrl,
  paths: undefined
});

assert.equal(jsonDeclarationPath("src/data.json"), "src/data.d.json.ts");
assert.equal(
  jsonDeclaration('{ "a-b": 1, "list": [{ "id": 1 }, { "id": "x", "note": null }], "none": [] }'),
  'declare const data: { "a-b": number; "list": ({ "id": number | string; "note"?: null })[]; "none": never[] };\nexport = data;\n'
);
assert.equal(jsonDeclaration("{,"), "declare const data: any;\nexport = data;\n");

console.log("studio editor language ok");
