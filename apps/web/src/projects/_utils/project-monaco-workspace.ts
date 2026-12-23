import * as monaco from "monaco-editor";

import { editorLanguageForPath } from "@/projects/_utils/project-editor-language.ts";
import { jsonDeclaration, jsonDeclarationPath } from "@/projects/_utils/project-json-declarations.ts";
import { selectTypeScriptModelPaths } from "@/projects/_utils/project-typescript-models.ts";
import {
  packageNamesFromManifest,
  projectTypeScriptOptionsFromWorkspace,
  resolveModulePaths
} from "@/projects/_utils/project-typescript-options.ts";
import { workspaceDeclarations } from "@/projects/_utils/project-workspace-declarations.ts";
import type { ProjectTypeScriptOptions } from "@/projects/_utils/project-typescript-options.ts";
import type { PackageTypes } from "#src/runtime/kernel/package-types.ts";

interface ProjectTextFile {
  readonly kind: "text" | "binary";
  readonly path: string;
}

interface SyncProjectWorkspaceInput {
  readonly files: readonly ProjectTextFile[];
  readonly priorityPaths: readonly string[];
  readonly projectKey: string;
  readonly readText: (path: string) => string;
}

const MANIFEST_PATH = "package.json";
const WORKSPACE_DECLARATIONS_PATH = "__nuriteo__/workspace-modules.d.ts";
const managedModelsByProject = new Map<string, Set<string>>();
const manifestByProject = new Map<string, string | undefined>();
const packageTypesByProject = new Map<string, PackageTypes>();
/** Declarations for each project's JSON files: the editor's TypeScript reads scripts only, so it cannot import the files themselves. */
const jsonFilesByProject = new Map<string, ReadonlyMap<string, string>>();
const optionsByProject = new Map<string, ProjectTypeScriptOptions>();
/**
 * Errors only the untyped stand-ins cause: a generic call to an `any` function (2347), a type
 * imported from an untyped module (2709), and type arguments given to one (2315, `DragEvent<T>`).
 * Ignored until the packages' declarations arrive.
 */
const STAND_IN_DIAGNOSTICS = [2315, 2347, 2709];
let typescriptDefaultsConfigured = false;

export function configureMonacoTypeScript(): void {
  if (typescriptDefaultsConfigured) return;
  typescriptDefaultsConfigured = true;

  for (const defaults of [monaco.typescript.typescriptDefaults, monaco.typescript.javascriptDefaults]) {
    defaults.setDiagnosticsOptions({ onlyVisible: true });
    defaults.setEagerModelSync(true);
  }
}

export function monacoModelPath(projectKey: string, path: string): string {
  return monacoModelUri(projectKey, path).toString();
}

export function syncProjectMonacoWorkspace(input: SyncProjectWorkspaceInput): void {
  configureMonacoTypeScript();
  optionsByProject.set(input.projectKey, readProjectTypeScriptOptions(input));
  applyProjectTypeScriptOptions(input.projectKey);
  const managedUris = managedModelsByProject.get(input.projectKey) ?? new Set<string>();
  const nextManagedUris = new Set<string>();
  const selectedFiles = selectWorkspaceFiles(input);
  const jsonFiles = new Map<string, string>();

  for (const file of selectedFiles) {
    let value: string;
    try {
      value = input.readText(file.path);
    } catch {
      continue;
    }
    if (isImportableJson(file.path)) jsonFiles.set(jsonDeclarationPath(file.path), jsonDeclaration(value));
    const uri = monacoModelUri(input.projectKey, file.path);
    nextManagedUris.add(uri.toString());
    const model = monaco.editor.getModel(uri);
    if (model === null) {
      monaco.editor.createModel(value, editorLanguageForPath(file.path), uri);
    } else if (model.getValue(undefined, true) !== value && !isModelAttachedToEditor(model)) {
      model.setValue(value);
    }
  }

  setProjectJsonFiles(input.projectKey, jsonFiles);
  manifestByProject.set(input.projectKey, readManifest(input));
  nextManagedUris.add(syncWorkspaceDeclarations(input.projectKey).toString());

  for (const uri of managedUris) {
    if (nextManagedUris.has(uri)) continue;
    const model = monaco.editor.getModel(monaco.Uri.parse(uri));
    if (model !== null && !isModelAttachedToEditor(model)) model.dispose();
  }
  managedModelsByProject.set(input.projectKey, nextManagedUris);
}

export function disposeProjectMonacoWorkspace(projectKey: string): void {
  const managedUris = managedModelsByProject.get(projectKey);
  if (managedUris === undefined) return;
  managedModelsByProject.delete(projectKey);
  manifestByProject.delete(projectKey);
  optionsByProject.delete(projectKey);
  setProjectJsonFiles(projectKey, new Map());
  for (const uri of managedUris) monaco.editor.getModel(monaco.Uri.parse(uri))?.dispose();
}

/**
 * Gives the language service the declarations the kernel's node_modules holds for the project, at
 * the paths its node_modules resolution looks for them; the packages they type lose the untyped
 * shorthand. Without them (no kernel, or nothing installed yet) every dependency stays untyped.
 */
export function setProjectPackageTypes(projectKey: string, types: PackageTypes | undefined): void {
  const current = packageTypesByProject.get(projectKey);
  if (current === types || (current !== undefined && types !== undefined && samePackageTypes(current, types))) return;
  if (types === undefined) packageTypesByProject.delete(projectKey);
  else packageTypesByProject.set(projectKey, types);
  syncExtraLibs();
  applyProjectTypeScriptOptions(projectKey);
  if (manifestByProject.has(projectKey)) syncWorkspaceDeclarations(projectKey);
}

function samePackageTypes(left: PackageTypes, right: PackageTypes): boolean {
  if (left.typed.size !== right.typed.size) return false;
  for (const name of left.typed) if (!right.typed.has(name)) return false;
  return sameTexts(left.files, right.files);
}

function sameTexts(left: ReadonlyMap<string, string>, right: ReadonlyMap<string, string>): boolean {
  if (left.size !== right.size) return false;
  for (const [path, text] of left) if (right.get(path) !== text) return false;
  return true;
}

function isImportableJson(path: string): boolean {
  return path.endsWith(".json") && !/(?:^|\/)(?:package-lock|npm-shrinkwrap|tsconfig[^/]*)\.json$/u.test(path);
}

function setProjectJsonFiles(projectKey: string, files: ReadonlyMap<string, string>): void {
  if (sameTexts(jsonFilesByProject.get(projectKey) ?? new Map(), files)) return;
  if (files.size === 0) jsonFilesByProject.delete(projectKey);
  else jsonFilesByProject.set(projectKey, files);
  syncExtraLibs();
}

function syncExtraLibs(): void {
  // The root spelled as in the models' names, the rest unencoded (`@types`), as the language service
  // spells the node_modules paths it derives from a model's name.
  const projects = [
    ...[...packageTypesByProject].map(([projectKey, types]) => [projectKey, types.files] as const),
    ...jsonFilesByProject
  ];
  const libs = projects.flatMap(([projectKey, files]) => {
    const root = monacoModelUri(projectKey, "").toString();
    return [...files].map(([path, content]) => ({ content, filePath: `${root}${path}` }));
  });
  for (const defaults of [monaco.typescript.typescriptDefaults, monaco.typescript.javascriptDefaults])
    defaults.setExtraLibs(libs);
}

function syncWorkspaceDeclarations(projectKey: string): monaco.Uri {
  const declarationUri = monacoModelUri(projectKey, WORKSPACE_DECLARATIONS_PATH);
  const declarationValue = workspaceDeclarations(
    manifestByProject.get(projectKey),
    packageTypesByProject.get(projectKey)?.typed
  );
  const declarationModel = monaco.editor.getModel(declarationUri);
  if (declarationModel === null) {
    monaco.editor.createModel(declarationValue, "typescript", declarationUri);
  } else if (declarationModel.getValue() !== declarationValue) {
    declarationModel.setValue(declarationValue);
  }
  return declarationUri;
}

function selectWorkspaceFiles(input: SyncProjectWorkspaceInput): readonly ProjectTextFile[] {
  const filesByPath = new Map(input.files.filter((file) => file.kind === "text").map((file) => [file.path, file]));
  const packageNames = new Set(packageNamesFromManifest(readManifest(input)));
  return selectTypeScriptModelPaths({
    files: input.files,
    packageNames,
    priorityPaths: input.priorityPaths
  }).flatMap((path) => {
    const file = filesByPath.get(path);
    return file === undefined ? [] : [file];
  });
}

function readProjectTypeScriptOptions(input: SyncProjectWorkspaceInput): ProjectTypeScriptOptions {
  const options = projectTypeScriptOptionsFromWorkspace((path) => {
    try {
      return input.readText(path);
    } catch {
      return undefined;
    }
  });
  return { ...options, ...resolveModulePaths(options, monacoModelUri(input.projectKey, "").toString()) };
}

function applyProjectTypeScriptOptions(projectKey: string): void {
  const options = optionsByProject.get(projectKey);
  if (options === undefined) return;
  const compilerOptions = monacoCompilerOptions(options);
  const isTyped = packageTypesByProject.has(projectKey);
  if (!isTyped) {
    // Dependencies are untyped stand-ins until their declarations arrive (workspaceDeclarations), so
    // every callback parameter they would type is an implicit any, and their type imports look unused.
    compilerOptions.noImplicitAny = false;
    compilerOptions.noUnusedLocals = false;
  }
  for (const defaults of [monaco.typescript.typescriptDefaults, monaco.typescript.javascriptDefaults]) {
    defaults.setCompilerOptions(compilerOptions);
    defaults.setDiagnosticsOptions({ diagnosticCodesToIgnore: isTyped ? [] : STAND_IN_DIAGNOSTICS, onlyVisible: true });
  }
}

function monacoCompilerOptions(options: ProjectTypeScriptOptions): monaco.typescript.CompilerOptions {
  const compilerOptions: monaco.typescript.CompilerOptions = {
    // Lets an import of data.json use data.d.json.ts (project-json-declarations.ts).
    allowArbitraryExtensions: true,
    allowImportingTsExtensions: true,
    allowJs: options.allowJs,
    allowNonTsExtensions: true,
    allowSyntheticDefaultImports: options.allowSyntheticDefaultImports,
    checkJs: options.checkJs,
    esModuleInterop: options.esModuleInterop,
    experimentalDecorators: options.experimentalDecorators,
    forceConsistentCasingInFileNames: options.forceConsistentCasingInFileNames,
    isolatedModules: options.isolatedModules,
    jsx: monacoJsx(options.jsx),
    module: options.module === "commonjs" ? monaco.typescript.ModuleKind.CommonJS : monaco.typescript.ModuleKind.ESNext,
    moduleResolution: monaco.typescript.ModuleResolutionKind.NodeJs,
    noEmit: true,
    noUnusedLocals: options.noUnusedLocals,
    noUnusedParameters: options.noUnusedParameters,
    resolveJsonModule: options.resolveJsonModule,
    skipLibCheck: options.skipLibCheck,
    strict: options.strict,
    target: monacoTarget(options.target)
  };
  if (options.baseUrl !== undefined) compilerOptions.baseUrl = options.baseUrl;
  // tsconfig.json takes any case (`ES2022`, `DOM`); Monaco finds its bundled libraries by lower-case name only.
  if (options.lib !== undefined) compilerOptions.lib = options.lib.map((name) => name.toLowerCase());
  if (options.paths !== undefined) compilerOptions.paths = copyPaths(options.paths);
  return compilerOptions;
}

function monacoJsx(jsx: ProjectTypeScriptOptions["jsx"]): monaco.typescript.JsxEmit {
  switch (jsx) {
    case "preserve":
      return monaco.typescript.JsxEmit.Preserve;
    case "react":
      return monaco.typescript.JsxEmit.React;
    case "react-jsx":
      return monaco.typescript.JsxEmit.ReactJSX;
    case "react-jsxdev":
      return monaco.typescript.JsxEmit.ReactJSXDev;
    case "react-native":
      return monaco.typescript.JsxEmit.ReactNative;
    default: {
      const unreachable: never = jsx;
      return unreachable;
    }
  }
}

function monacoTarget(target: ProjectTypeScriptOptions["target"]): monaco.typescript.ScriptTarget {
  switch (target) {
    case "es5":
      return monaco.typescript.ScriptTarget.ES5;
    case "es2015":
      return monaco.typescript.ScriptTarget.ES2015;
    case "es2016":
      return monaco.typescript.ScriptTarget.ES2016;
    case "es2017":
      return monaco.typescript.ScriptTarget.ES2017;
    case "es2018":
      return monaco.typescript.ScriptTarget.ES2018;
    case "es2019":
      return monaco.typescript.ScriptTarget.ES2019;
    case "es2020":
      return monaco.typescript.ScriptTarget.ES2020;
    case "esnext":
      return monaco.typescript.ScriptTarget.ESNext;
    default: {
      const unreachable: never = target;
      return unreachable;
    }
  }
}

function copyPaths(paths: Readonly<Record<string, readonly string[]>>): Record<string, string[]> {
  const copy: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(paths)) copy[key] = [...value];
  return copy;
}

function readManifest(input: SyncProjectWorkspaceInput): string | undefined {
  if (!input.files.some((file) => file.kind === "text" && file.path === MANIFEST_PATH)) return undefined;
  try {
    return input.readText(MANIFEST_PATH);
  } catch {
    return undefined;
  }
}

function monacoModelUri(projectKey: string, path: string): monaco.Uri {
  const normalizedPath = path.replace(/^\/+|\.{2,}(?:\/|$)/gu, "");
  return monaco.Uri.from({
    scheme: "file",
    path: `/nuriteo/${encodeURIComponent(projectKey)}/${normalizedPath}`
  });
}

function isModelAttachedToEditor(model: monaco.editor.ITextModel): boolean {
  return monaco.editor.getEditors().some((editor) => editor.getModel() === model);
}
