import assert from "node:assert/strict";

import ts from "typescript";

import { workspaceDeclarations } from "../../src/projects/_utils/project-workspace-declarations.ts";
import { acquirePackageTypes } from "../../src/runtime/kernel/package-types.ts";
import type { PackageTypes, ReadFiles } from "../../src/runtime/kernel/package-types.ts";

const MANIFEST = JSON.stringify({
  dependencies: { "typed-pkg": "1.0.0", "needs-types": "1.0.0", untyped: "1.0.0", react: "1.0.0", "exports-only": "1.0.0" },
  devDependencies: { "@types/needs-types": "1.0.0", "@types/react": "1.0.0" }
});

/** A project's node_modules as the kernel holds it, by project-relative path. */
const TREE = new Map<string, string>([
  ["package.json", MANIFEST],
  ["node_modules/typed-pkg/package.json", JSON.stringify({ name: "typed-pkg", types: "./lib/index.d.ts", main: "./lib/index.js" })],
  ["node_modules/typed-pkg/lib/index.js", "exports.typed = (value) => ({ ok: true, value });"],
  ["node_modules/typed-pkg/lib/index.d.ts", 'import type { Result } from "./result.js";\nexport declare function typed(value: number): Result;\n'],
  ["node_modules/typed-pkg/lib/result.d.ts", 'import type { Brand } from "brand-types";\nexport type Result = { readonly ok: true; readonly value: number; readonly brand: Brand };\n'],
  ["node_modules/brand-types/package.json", JSON.stringify({ name: "brand-types", typings: "brand.d.ts" })],
  ["node_modules/brand-types/brand.d.ts", 'export type Brand = "brand";\n'],
  ["node_modules/needs-types/package.json", JSON.stringify({ name: "needs-types", main: "index.js", exports: { ".": "./index.js", "./client": "./client.js" } })],
  ["node_modules/needs-types/index.js", "exports.count = 1;"],
  ["node_modules/@types/needs-types/package.json", JSON.stringify({ name: "@types/needs-types", types: "index.d.ts", exports: { ".": { types: "./index.d.ts" }, "./client": { types: "./client.d.ts" } } })],
  ["node_modules/@types/needs-types/index.d.ts", '/// <reference types="ambient-globals" />\nexport declare const count: number;\n'],
  ["node_modules/@types/needs-types/client.d.ts", "export declare function connect(url: string): void;\n"],
  ["node_modules/@types/ambient-globals/index.d.ts", "declare var ambientFlag: boolean;\n"],
  ["node_modules/untyped/package.json", JSON.stringify({ name: "untyped", main: "index.js" })],
  ["node_modules/untyped/index.js", "module.exports = {};"],
  ["node_modules/react/package.json", JSON.stringify({ name: "react", main: "index.js" })],
  ["node_modules/@types/react/package.json", JSON.stringify({ name: "@types/react", types: "index.d.ts" })],
  ["node_modules/@types/react/index.d.ts", "export {};\ndeclare global {\n  namespace JSX {\n    interface Element {}\n    interface IntrinsicElements { div: { id?: string } }\n  }\n}\n"],
  ["node_modules/exports-only/package.json", JSON.stringify({ name: "exports-only", exports: { ".": "./dist/index.js", "./client": { types: "./client.d.ts" } } })],
  ["node_modules/exports-only/dist/index.js", "export const tool = 1;"],
  ["node_modules/exports-only/dist/index.d.ts", "export declare const tool: number;\n"],
  ["node_modules/exports-only/client.d.ts", "declare var clientFlag: string;\n"],
  ["node_modules/unrelated/package.json", JSON.stringify({ name: "unrelated", types: "index.d.ts" })],
  ["node_modules/unrelated/index.d.ts", "export declare const unrelated: number;\n"]
]);

let readCalls = 0;
const readTree: ReadFiles = async (paths) => {
  readCalls += 1;
  return paths.map((path) => TREE.get(path) ?? null);
};

const SOURCE = `import { typed } from "typed-pkg";
import { count } from "needs-types";
import { connect } from "needs-types/client";
import untyped from "untyped";
import { tool } from "exports-only";
const result: string = typed(1);
const total: string = count;
connect(1);
untyped.anything(ambientFlag, tool.whatever);
const flag: number = clientFlag;
export const view = <div id="app" nope={1} />;
`;

/** Diagnostic messages for SOURCE when the editor holds `types` the way Monaco's language service does. */
function diagnostics(types: PackageTypes | undefined): string[] {
  const files = new Map<string, string>([
    ["/project/src/app.tsx", SOURCE],
    ["/project/src/env.d.ts", '/// <reference types="exports-only/client" />\n'],
    ["/project/__nuriteo__/workspace-modules.d.ts", workspaceDeclarations(MANIFEST, types?.typed ?? new Set())],
    ...[...(types?.files ?? [])].map(([path, text]): [string, string] => [`/project/${path}`, text])
  ]);
  const options: ts.CompilerOptions = {
    // Monaco's language service takes every extra lib, package.json included, as a root file.
    allowNonTsExtensions: true,
    traceResolution: process.env["TRACE"] === "1",
    jsx: ts.JsxEmit.Preserve,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    ignoreDeprecations: "6.0",
    noEmit: true,
    skipLibCheck: true,
    strict: true,
    target: ts.ScriptTarget.ESNext
  };
  const host = ts.createCompilerHost(options);
  const onDisk = { fileExists: host.fileExists, readFile: host.readFile, getSourceFile: host.getSourceFile };
  host.fileExists = (path) => files.has(path) || (!path.startsWith("/project/") && onDisk.fileExists(path));
  host.readFile = (path) => files.get(path) ?? (path.startsWith("/project/") ? undefined : onDisk.readFile(path));
  host.getSourceFile = (path, language) => {
    const text = files.get(path);
    return text === undefined ? onDisk.getSourceFile(path, language) : ts.createSourceFile(path, text, language);
  };
  // Monaco's host lists no directories, so no @types package is included unless something references it.
  host.getDirectories = () => [];
  host.directoryExists = () => true;
  host.realpath = (path) => path;
  host.getCurrentDirectory = () => "/project";
  const program = ts.createProgram({ rootNames: [...files.keys()], options, host });
  return ts.getPreEmitDiagnostics(program, program.getSourceFile("/project/src/app.tsx")).map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, " "));
}

{
  const types = await acquirePackageTypes(MANIFEST, readTree);
  assert.deepEqual([...types.typed].sort(), ["needs-types", "react", "typed-pkg"], "packages with their own or @types declarations are typed; one with neither, or with an entry only `exports` names, is not");
  assert.deepEqual([...types.files.keys()].sort(), [
    "node_modules/@types/ambient-globals/index.d.ts",
    "node_modules/@types/needs-types/client.d.ts",
    "node_modules/@types/needs-types/index.d.ts",
    "node_modules/@types/needs-types/package.json",
    "node_modules/@types/react/index.d.ts",
    "node_modules/@types/react/package.json",
    "node_modules/brand-types/brand.d.ts",
    "node_modules/brand-types/package.json",
    "node_modules/exports-only/client.d.ts",
    "node_modules/typed-pkg/lib/index.d.ts",
    "node_modules/typed-pkg/lib/result.d.ts",
    "node_modules/typed-pkg/package.json"
  ], "the entry declarations, the subpath @types offers, and what they import and reference, and nothing else");
  assert.ok(readCalls <= 12, `reads go out in batches, not one call per file (${readCalls} calls)`);
  console.log("  ok acquisition takes the declarations a dependency's types reach, through @types and type references, and nothing unrelated");

  const typedErrors = diagnostics(types);
  assert.ok(typedErrors.some((message) => message.includes("Type 'Result' is not assignable to type 'string'")), typedErrors.join("\n"));
  assert.ok(typedErrors.some((message) => message.includes("Type 'number' is not assignable to type 'string'")), typedErrors.join("\n"));
  assert.ok(typedErrors.some((message) => message.includes("Argument of type 'number' is not assignable to parameter of type 'string'")), typedErrors.join("\n"));
  assert.ok(typedErrors.some((message) => message.includes("Property 'nope' does not exist")), `React's JSX types check props: ${typedErrors.join("\n")}`);
  assert.ok(typedErrors.some((message) => message.includes("Type 'string' is not assignable to type 'number'")), `a typed subpath of an otherwise untyped package is checked: ${typedErrors.join("\n")}`);
  assert.equal(typedErrors.length, 5, `the untyped package and the referenced globals raise nothing: ${typedErrors.join("\n")}`);
  console.log("  ok with the acquired declarations, typed packages are checked, JSX props are checked, and an untyped package stays any");

  assert.deepEqual(diagnostics(undefined), ["Cannot find name 'ambientFlag'.", "Cannot find name 'clientFlag'."], "without declarations every dependency and element is any, as before; only the globals a type package brings are missing");
  console.log("  ok without declarations the untyped shorthand keeps every import quiet");
}

{
  const empty = await acquirePackageTypes(MANIFEST, async (paths) => paths.map(() => null));
  assert.deepEqual([empty.files.size, empty.typed.size], [0, 0], "before an install nothing is typed");
  const capped = await acquirePackageTypes(MANIFEST, readTree, { maxFiles: 3, maxLength: Number.MAX_SAFE_INTEGER });
  assert.equal(capped.files.size, 3, "acquisition stops at its file bound");
  console.log("  ok an empty node_modules yields nothing, and the bounds hold");
}
