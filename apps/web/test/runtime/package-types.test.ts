import assert from "node:assert/strict";

import ts from "typescript";

import { workspaceDeclarations } from "../../src/projects/_utils/project-workspace-declarations.ts";
import { acquirePackageTypes } from "../../src/runtime/kernel/package-types.ts";
import type { PackageTypes, ReadFiles } from "../../src/runtime/kernel/package-types.ts";

const MANIFEST = JSON.stringify({
  dependencies: {
    "typed-pkg": "1.0.0",
    "needs-types": "1.0.0",
    untyped: "1.0.0",
    react: "1.0.0",
    "exports-only": "1.0.0"
  },
  devDependencies: { "@types/needs-types": "1.0.0", "@types/react": "1.0.0" }
});

/** A project's node_modules as the kernel holds it, by project-relative path. */
const TREE = new Map<string, string>([
  ["package.json", MANIFEST],
  [
    "node_modules/typed-pkg/package.json",
    JSON.stringify({ name: "typed-pkg", types: "./lib/index.d.ts", main: "./lib/index.js" })
  ],
  ["node_modules/typed-pkg/lib/index.js", "exports.typed = (value) => ({ ok: true, value });"],
  [
    "node_modules/typed-pkg/lib/index.d.ts",
    'import type { Result } from "./result.js";\nexport declare function typed(value: number): Result;\n'
  ],
  [
    "node_modules/typed-pkg/lib/result.d.ts",
    'import type { Brand } from "brand-types";\nexport type Result = { readonly ok: true; readonly value: number; readonly brand: Brand };\n'
  ],
  ["node_modules/brand-types/package.json", JSON.stringify({ name: "brand-types", typings: "brand.d.ts" })],
  ["node_modules/brand-types/brand.d.ts", 'export type Brand = "brand";\n'],
  [
    "node_modules/needs-types/package.json",
    JSON.stringify({ name: "needs-types", main: "index.js", exports: { ".": "./index.js", "./client": "./client.js" } })
  ],
  ["node_modules/needs-types/index.js", "exports.count = 1;"],
  [
    "node_modules/@types/needs-types/package.json",
    JSON.stringify({
      name: "@types/needs-types",
      types: "index.d.ts",
      exports: { ".": { types: "./index.d.ts" }, "./client": { types: "./client.d.ts" } }
    })
  ],
  [
    "node_modules/@types/needs-types/index.d.ts",
    '/// <reference types="ambient-globals" />\nexport declare const count: number;\n'
  ],
  ["node_modules/@types/needs-types/client.d.ts", "export declare function connect(url: string): void;\n"],
  ["node_modules/@types/ambient-globals/index.d.ts", "declare var ambientFlag: boolean;\n"],
  ["node_modules/untyped/package.json", JSON.stringify({ name: "untyped", main: "index.js" })],
  ["node_modules/untyped/index.js", "module.exports = {};"],
  ["node_modules/react/package.json", JSON.stringify({ name: "react", main: "index.js" })],
  ["node_modules/@types/react/package.json", JSON.stringify({ name: "@types/react", types: "index.d.ts" })],
  [
    "node_modules/@types/react/index.d.ts",
    "export {};\ndeclare global {\n  namespace JSX {\n    interface Element {}\n    interface IntrinsicElements { div: { id?: string } }\n  }\n}\n"
  ],
  [
    "node_modules/exports-only/package.json",
    JSON.stringify({
      name: "exports-only",
      exports: { ".": "./dist/index.js", "./client": { types: "./client.d.ts" } }
    })
  ],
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
untyped.anything(ambientFlag, tool.toFixed(), tool.whatever);
const flag: number = clientFlag;
export const view = <div id="app" nope={1} />;
`;

/** Diagnostic messages for `source` when the editor holds `types` the way Monaco's language service does. */
function diagnostics(types: PackageTypes | undefined, { manifest = MANIFEST, source = SOURCE } = {}): string[] {
  const files = new Map<string, string>([
    ["/project/src/app.tsx", source],
    ["/project/src/env.d.ts", '/// <reference types="exports-only/client" />\n'],
    ["/project/__nuriteo__/workspace-modules.d.ts", workspaceDeclarations(manifest, types?.typed)],
    ...[...(types?.files ?? [])].map(([path, text]): [string, string] => [`/project/${path}`, text])
  ]);
  const options: ts.CompilerOptions = {
    // Monaco's language service takes every extra lib, package.json included, as a root file. It
    // resolves with node10, which reads no `exports`.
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
  return ts
    .getPreEmitDiagnostics(program, program.getSourceFile("/project/src/app.tsx"))
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, " "));
}

{
  const types = await acquirePackageTypes(MANIFEST, readTree);
  assert.deepEqual(
    [...types.typed].sort(),
    ["exports-only", "needs-types", "react", "typed-pkg"],
    "packages with their own, @types or `exports` declarations are typed; one with none is not"
  );
  assert.deepEqual(
    [...types.files.keys()].sort(),
    [
      "node_modules/@types/ambient-globals/index.d.ts",
      "node_modules/@types/needs-types/client.d.ts",
      "node_modules/@types/needs-types/index.d.ts",
      "node_modules/@types/needs-types/package.json",
      "node_modules/@types/react/index.d.ts",
      "node_modules/@types/react/package.json",
      "node_modules/brand-types/brand.d.ts",
      "node_modules/brand-types/package.json",
      "node_modules/exports-only/client.d.ts",
      "node_modules/exports-only/dist/index.d.ts",
      "node_modules/exports-only/package.json",
      "node_modules/typed-pkg/lib/index.d.ts",
      "node_modules/typed-pkg/lib/result.d.ts",
      "node_modules/typed-pkg/package.json"
    ],
    "the entry declarations, the subpath @types offers, and what they import and reference, and nothing else"
  );
  assert.ok(readCalls <= 12, `reads go out in batches, not one call per file (${readCalls} calls)`);
  console.log(
    "  ok acquisition takes the declarations a dependency's types reach, through @types and type references, and nothing unrelated"
  );

  const typedErrors = diagnostics(types);
  assert.ok(
    typedErrors.some((message) => message.includes("Type 'Result' is not assignable to type 'string'")),
    typedErrors.join("\n")
  );
  assert.ok(
    typedErrors.some((message) => message.includes("Type 'number' is not assignable to type 'string'")),
    typedErrors.join("\n")
  );
  assert.ok(
    typedErrors.some((message) =>
      message.includes("Argument of type 'number' is not assignable to parameter of type 'string'")
    ),
    typedErrors.join("\n")
  );
  assert.ok(
    typedErrors.some((message) => message.includes("Property 'nope' does not exist")),
    `React's JSX types check props: ${typedErrors.join("\n")}`
  );
  assert.ok(
    typedErrors.some((message) => message.includes("Type 'string' is not assignable to type 'number'")),
    `a typed subpath of an otherwise untyped package is checked: ${typedErrors.join("\n")}`
  );
  assert.ok(
    typedErrors.some((message) => message.includes("Property 'whatever' does not exist on type 'number'")),
    `an entry only \`exports\` names is checked: ${typedErrors.join("\n")}`
  );
  assert.equal(
    typedErrors.length,
    6,
    `the untyped package and the referenced globals raise nothing: ${typedErrors.join("\n")}`
  );
  console.log(
    "  ok with the acquired declarations, typed packages are checked, JSX props are checked, and an untyped package stays any"
  );

  assert.deepEqual(
    diagnostics(undefined),
    ["Cannot find name 'ambientFlag'.", "Cannot find name 'clientFlag'."],
    "without declarations every dependency and element is any, as before; only the globals a type package brings are missing"
  );
  console.log("  ok without declarations the untyped shorthand keeps every import quiet");
}

{
  const empty = await acquirePackageTypes(MANIFEST, async (paths) => paths.map(() => null));
  assert.deepEqual([empty.files.size, empty.typed.size], [0, 0], "before an install nothing is typed");
  const capped = await acquirePackageTypes(MANIFEST, readTree, { maxFiles: 3, maxLength: Number.MAX_SAFE_INTEGER });
  assert.equal(capped.files.size, 3, "acquisition stops at its file bound");
  console.log("  ok an empty node_modules yields nothing, and the bounds hold");
}

/** Packages whose declarations only `exports` leads to, in each shape `exports` takes. */
const EXPORTS_MANIFEST = JSON.stringify({
  dependencies: {
    "string-entry": "1.0.0",
    conditions: "1.0.0",
    "subpath-only": "1.0.0",
    wildcard: "1.0.0",
    "@scope/fallbacks": "1.0.0"
  }
});
const EXPORTS_TREE = new Map<string, string>([
  ["package.json", EXPORTS_MANIFEST],
  ["node_modules/string-entry/package.json", JSON.stringify({ name: "string-entry", exports: "./lib/main.js" })],
  ["node_modules/string-entry/lib/main.d.ts", "export declare function hello(name: string): string;\n"],
  [
    "node_modules/conditions/package.json",
    JSON.stringify({
      name: "conditions",
      types: "./cjs/index.d.ts",
      exports: {
        ".": {
          require: { types: "./cjs/index.d.ts", default: "./cjs/index.js" },
          import: { types: "./esm/index.d.mts", default: "./esm/index.mjs" }
        },
        "./package.json": "./package.json"
      }
    })
  ],
  ["node_modules/conditions/cjs/index.d.ts", 'export declare const flavor: "cjs";\n'],
  ["node_modules/conditions/esm/index.d.mts", 'export declare const flavor: "esm";\n'],
  [
    "node_modules/subpath-only/package.json",
    JSON.stringify({
      name: "subpath-only",
      exports: { "./client": { types: "./types/client.d.ts", default: "./client.js" }, "./hidden": null }
    })
  ],
  ["node_modules/subpath-only/types/client.d.ts", "export declare function connect(port: number): void;\n"],
  [
    "node_modules/wildcard/package.json",
    JSON.stringify({
      name: "wildcard",
      exports: { ".": { types: "./index.d.ts" }, "./parts/*": { types: "./dist/parts/*.d.ts" } }
    })
  ],
  ["node_modules/wildcard/index.d.ts", 'export { part } from "wildcard/parts/alpha";\n'],
  ["node_modules/wildcard/dist/parts/alpha.d.ts", "export declare const part: { readonly id: number };\n"],
  [
    "node_modules/@scope/fallbacks/package.json",
    JSON.stringify({ name: "@scope/fallbacks", exports: { ".": [{ types: "./missing.d.ts" }, "./fallback.js"] } })
  ],
  ["node_modules/@scope/fallbacks/fallback.d.ts", "export declare const fallback: boolean;\n"]
]);
const EXPORTS_SOURCE = `import { hello } from "string-entry";
import { flavor } from "conditions";
import { connect } from "subpath-only/client";
import hidden from "subpath-only/hidden";
import { part } from "wildcard";
import beta from "wildcard/parts/beta";
import { fallback } from "@scope/fallbacks";
hello(1);
const cjs: "cjs" = flavor;
connect("port");
const id: string = part.id;
const yes: string = fallback;
export const rest = [hidden.anything, beta.anything, cjs, id, yes];
`;
const EXPORTS_ERRORS = [
  "Argument of type 'number' is not assignable to parameter of type 'string'.",
  "Type '\"esm\"' is not assignable to type '\"cjs\"'.",
  "Argument of type 'string' is not assignable to parameter of type 'number'.",
  "Type 'number' is not assignable to type 'string'.",
  "Type 'boolean' is not assignable to type 'string'."
];
const readFrom =
  (tree: ReadonlyMap<string, string>): ReadFiles =>
  async (paths) =>
    paths.map((path) => tree.get(path) ?? null);
const exportsDiagnostics = (types: PackageTypes | undefined): string[] =>
  diagnostics(types, { manifest: EXPORTS_MANIFEST, source: EXPORTS_SOURCE });

{
  const types = await acquirePackageTypes(EXPORTS_MANIFEST, readFrom(EXPORTS_TREE));
  assert.deepEqual(
    [...types.typed].sort(),
    ["@scope/fallbacks", "conditions", "string-entry", "wildcard"],
    "an entry `exports` names is typed whatever shape names it; a package that exports only subpaths is not"
  );
  assert.equal(
    types.files.get("node_modules/conditions/package.json"),
    JSON.stringify({ name: "conditions", types: "./esm/index.d.mts" }),
    "the `import` condition wins over the `types` field node10 would read"
  );
  assert.equal(
    types.files.get("node_modules/subpath-only/client/package.json"),
    JSON.stringify({ types: "../types/client.d.ts" }),
    "a subpath node10 would miss is sent to its `exports` file"
  );
  assert.equal(
    types.files.get("node_modules/wildcard/parts/alpha/package.json"),
    JSON.stringify({ types: "../../dist/parts/alpha.d.ts" }),
    "a wildcard subpath a declaration imports is sent to the file its pattern names"
  );
  assert.ok(
    !types.files.has("node_modules/conditions/cjs/index.d.ts"),
    "the declarations `exports` passes over stay out"
  );
  assert.deepEqual(
    exportsDiagnostics(types).sort(),
    [...EXPORTS_ERRORS].sort(),
    "node10 resolution reaches every `exports` entry; a `null` and an unmatched wildcard subpath stay untyped without errors"
  );
  assert.deepEqual(exportsDiagnostics(undefined), [], "before an install every one of them is untyped and quiet");
  console.log(
    "  ok `exports` strings, conditions, nested conditions, subpaths, wildcards and fallback arrays reach the editor through node10 resolution"
  );
}

{
  const withoutWildcard = new Map([...EXPORTS_TREE].filter(([path]) => !path.startsWith("node_modules/wildcard/")));
  const removed = await acquirePackageTypes(EXPORTS_MANIFEST, readFrom(withoutWildcard));
  assert.ok(
    !removed.typed.has("wildcard") &&
      ![...removed.files.keys()].some((path) => path.startsWith("node_modules/wildcard/")),
    "a package removed from node_modules takes its declarations and redirects with it"
  );
  assert.deepEqual(
    exportsDiagnostics(removed).sort(),
    EXPORTS_ERRORS.filter((message) => message !== "Type 'number' is not assignable to type 'string'.").sort(),
    "its imports are untyped again while the rest stay checked"
  );
  const gone = await acquirePackageTypes(EXPORTS_MANIFEST, readFrom(new Map([["package.json", EXPORTS_MANIFEST]])));
  assert.deepEqual([gone.files.size, gone.typed.size], [0, 0], "with node_modules gone nothing is typed");
  console.log(
    "  ok declarations follow node_modules: a removed package, or all of node_modules, leaves the editor untyped again"
  );
}

{
  // As next ships navigation-types/compat, which makes usePathname() nullable for projects with pages/.
  const manifest = JSON.stringify({ dependencies: { router: "1.0.0" } });
  const compat = "node_modules/router/compat/navigation.d.ts";
  const tree = new Map<string, string>([
    ["package.json", manifest],
    [
      "node_modules/router/package.json",
      JSON.stringify({
        name: "router",
        types: "index.d.ts",
        files: ["navigation.d.ts", "compat/navigation.d.ts", "client.d.ts"]
      })
    ],
    ["node_modules/router/index.d.ts", "export {};\n"],
    ["node_modules/router/navigation.d.ts", "export declare function usePathname(): string;\n"],
    [
      compat,
      'import type {} from "router";\ndeclare module "router/navigation" {\n  export function usePathname(): string | null;\n}\n'
    ],
    ["node_modules/router/client.d.ts", 'declare module "router/virtual" {\n  export const id: number;\n}\n']
  ]);
  const source =
    'import { usePathname } from "router/navigation";\nimport { id } from "router/virtual";\nexport const path: string = usePathname();\nexport const virtual: number = id;\n';
  const types = await acquirePackageTypes(manifest, readFrom(tree));
  assert.ok(
    !types.files.has(compat),
    "a file that changes the package's own modules stays out while nothing references it"
  );
  assert.ok(
    types.files.has("node_modules/router/client.d.ts"),
    "one that declares new modules, as vite/client does, comes along"
  );
  assert.deepEqual(diagnostics(types, { manifest, source }), []);
  const mixed = await acquirePackageTypes(
    manifest,
    readFrom(new Map([...tree, ["next-env.d.ts", '/// <reference types="router/compat/navigation" />\n']]))
  );
  assert.ok(mixed.files.has(compat), "next-env.d.ts asks for it in a project that needs it");
  console.log(
    "  ok a package's optional augmentations of its own modules apply only where the project references them"
  );
}

{
  const manifest = JSON.stringify({ devDependencies: { "@types/node": "1.0.0" } });
  const tree = new Map<string, string>([
    ["package.json", manifest],
    ["node_modules/@types/node/package.json", JSON.stringify({ name: "@types/node", types: "index.d.ts" })],
    [
      "node_modules/@types/node/index.d.ts",
      '/// <reference path="path.d.ts" />\ndeclare var process: { cwd(): string };\n'
    ],
    [
      "node_modules/@types/node/path.d.ts",
      'declare module "node:path" {\n  export function join(...parts: string[]): string;\n}\n'
    ]
  ]);
  const source = 'import { join } from "node:path";\nexport const at: string = join(process.cwd(), "a");\n';
  assert.deepEqual(diagnostics(await acquirePackageTypes(manifest, readFrom(tree)), { manifest, source }), []);
  console.log("  ok an @types package the project lists applies without anything referencing it");
}

{
  const manifest = JSON.stringify({ devDependencies: { "@types/node": "1.0.0", "@types/react": "1.0.0" } });
  const source =
    'import { readFile } from "node:fs/promises";\nexport const text = readFile(process.cwd());\nexport type Failure = NodeJS.ErrnoException;\nexport type Children = React.ReactNode;\nexport const wrong: string = 1;\n';
  assert.deepEqual(diagnostics(undefined, { manifest, source }), ["Type 'number' is not assignable to type 'string'."]);
  assert.ok(
    diagnostics(undefined, { manifest: "{}", source }).length > 1,
    "only a listed @types package has a stand-in"
  );
  console.log("  ok before an install a listed @types/node or @types/react has a stand-in, and real errors still show");
}

{
  const manifest = JSON.stringify({ dependencies: { next: "15.0.0" } });
  const source =
    'import { notFound, redirect, usePathname } from "next/navigation";\ndeclare const order: { id: string } | undefined;\nexport function page(): string {\n  if (order === undefined) notFound();\n  return order.id;\n}\nexport async function save(): Promise<string> {\n  redirect("/orders");\n}\nexport const path = usePathname();\nexport const wrong: string = 1;\n';
  assert.deepEqual(diagnostics(undefined, { manifest, source }), ["Type 'number' is not assignable to type 'string'."]);
  assert.ok(
    diagnostics(undefined, { manifest: JSON.stringify({ dependencies: { other: "1.0.0" } }), source }).length > 1,
    "only a listed next has the stand-in"
  );
  console.log("  ok before an install notFound() and redirect() end a branch, and real errors still show");
}
