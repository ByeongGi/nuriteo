// `require()` of an ES module nothing has imported yet. Node evaluates such a module graph
// synchronously; the browser links modules only asynchronously, so this file evaluates the module
// itself: acorn parses it, the import and export syntax is rewritten into a function body, and each
// dependency comes through Node's own `require`, which brings a CommonJS file, a builtin, or
// another ES module back here. Imported names read the dependency's namespace live. The namespace
// is registered before the body runs, so a cycle sees it partly filled, as linking would.
//
// What differs from the engine: an imported name that some inner scope also declares is copied once
// when the body starts instead of read live; a module evaluated here and later reached by a static
// `import` from a module the browser links is a second instance (a dynamic `import()` gets this one).

type Node = { readonly type: string; readonly start: number; readonly end: number; readonly [key: string]: unknown };
type Program = Node & { readonly body: readonly Node[] };
type Identifier = Node & { readonly name: string };

export type RequireEsmHost = {
  parseModule(source: string): Program;
  fullAncestor(node: Node, callback: (node: Node, state: unknown, ancestors: readonly Node[]) => void): void;
  /** Node's `require` of `specifier` from `parent` (a file path, `node:` builtin, or package). */
  require(specifier: string, parent: string): unknown;
  /** The resolved filename `require` would load for `specifier`, or undefined for a builtin. */
  resolveFile(specifier: string, parent: string): string | undefined;
  /** The registered namespace of an ES module evaluated in this worker, if any. */
  namespaceOf(filename: string): object | undefined;
  register(filename: string, namespace: object): void;
  meta(filename: string): object;
  dynamicImport(filename: string): (specifier: unknown, options?: unknown) => Promise<object>;
  /** The guest-source rewrites every compiled script gets (awaits, dynamic `import(`). */
  finish(source: string, filename: string): string;
};

const IMPORTS = "__vk_esm_i";
const DEFAULT = "__vk_esm_default";
const META = "__vk_esm_meta";
const DEFINE = "__vk_esm_define";
const IMPORT = "__vkd_";

export class RequireAsyncModuleError extends Error {
  readonly code = "ERR_REQUIRE_ASYNC_MODULE";
  constructor(filename: string) {
    super(
      `require() cannot be used on an ESM graph with top-level await. Use import() instead. To see where the top-level await comes from, use --experimental-print-required-tla.\n  From ${filename}`
    );
    this.name = "Error";
  }
}

function moduleNamespace(): Record<string, unknown> {
  const namespace = Object.create(null) as Record<string, unknown>;
  Object.defineProperty(namespace, Symbol.toStringTag, { value: "Module" });
  return namespace;
}

/** What `import` of a CommonJS file or builtin yields: `default` is `module.exports`, plus its own names. */
function commonJsNamespace(exports: unknown): object {
  const namespace = moduleNamespace();
  if ((typeof exports === "object" && exports !== null) || typeof exports === "function") {
    for (const key of Object.keys(exports)) if (key !== "default") namespace[key] = Reflect.get(exports, key);
  }
  namespace["default"] = exports;
  namespace["module.exports"] = exports;
  return Object.freeze(namespace);
}

const nameOf = (node: unknown): string => {
  const value = node as { type: string; name?: string; value?: unknown };
  return value.type === "Identifier" ? String(value.name) : String(value.value);
};

function patternNames(pattern: unknown, into: Set<string>): void {
  if (typeof pattern !== "object" || pattern === null) return;
  const node = pattern as {
    type: string;
    name?: string;
    elements?: unknown[];
    properties?: { value?: unknown; argument?: unknown }[];
    left?: unknown;
    argument?: unknown;
  };
  if (node.type === "Identifier") into.add(String(node.name));
  else if (node.type === "ArrayPattern") for (const element of node.elements ?? []) patternNames(element, into);
  else if (node.type === "ObjectPattern")
    for (const property of node.properties ?? []) patternNames(property.value ?? property.argument, into);
  else if (node.type === "AssignmentPattern") patternNames(node.left, into);
  else if (node.type === "RestElement") patternNames(node.argument, into);
}

const FUNCTION_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

/** Whether `ancestors` (outermost first, `node` last) put `node` where it is a binding reference. */
function isReference(node: Identifier, ancestors: readonly Node[]): boolean {
  const parent = ancestors[ancestors.length - 2];
  if (parent === undefined) return true;
  switch (parent.type) {
    case "MemberExpression":
      return parent["object"] === node || parent["computed"] === true;
    case "Property":
    case "PropertyDefinition":
    case "MethodDefinition":
      return parent["value"] === node || (parent["key"] === node && parent["computed"] === true);
    case "LabeledStatement":
    case "BreakStatement":
    case "ContinueStatement":
    case "ImportSpecifier":
    case "ImportDefaultSpecifier":
    case "ImportNamespaceSpecifier":
    case "ExportSpecifier":
    case "MetaProperty":
      return false;
    default:
      return true;
  }
}

export class RequireEsm {
  readonly #host: RequireEsmHost;

  constructor(host: RequireEsmHost) {
    this.#host = host;
  }

  /** The namespace of the ES module `filename` with source `source`, evaluated now if it has not been. */
  evaluate(filename: string, source: string): object {
    const known = this.#host.namespaceOf(filename);
    if (known !== undefined) return known;
    const program = this.#host.parseModule(source);
    this.#rejectTopLevelAwait(program, filename);

    const namespace = moduleNamespace();
    this.#host.register(filename, namespace);

    const sources: string[] = [];
    const sourceIndex = (specifier: string): number => {
      const at = sources.indexOf(specifier);
      return at >= 0 ? at : sources.push(specifier) - 1;
    };
    /** Local import name -> [source index, imported name or "*"]. */
    const imported = new Map<string, readonly [number, string]>();
    /** Exported name -> expression reading it. */
    const exported = new Map<string, string>();
    const stars: number[] = [];
    const edits: { at: number; end: number; text: string }[] = [];
    const blank = (node: Node): void =>
      void edits.push({
        at: node.start,
        end: node.end,
        text: source.slice(node.start, node.end).replace(/[^\n]/g, " ")
      });
    const live = (local: string): string => {
      const binding = imported.get(local);
      return binding === undefined
        ? local
        : binding[1] === "*"
          ? `${IMPORTS}[${binding[0]}]`
          : `${IMPORTS}[${binding[0]}][${JSON.stringify(binding[1])}]`;
    };

    for (const statement of program.body) {
      if (statement.type === "ImportDeclaration") {
        const index = sourceIndex(String((statement["source"] as { value: unknown }).value));
        for (const specifier of statement["specifiers"] as Node[]) {
          const local = (specifier["local"] as Identifier).name;
          if (specifier.type === "ImportDefaultSpecifier") imported.set(local, [index, "default"]);
          else if (specifier.type === "ImportNamespaceSpecifier") imported.set(local, [index, "*"]);
          else imported.set(local, [index, nameOf(specifier["imported"])]);
        }
        blank(statement);
      }
    }

    for (const statement of program.body) {
      if (statement.type === "ExportAllDeclaration") {
        const index = sourceIndex(String((statement["source"] as { value: unknown }).value));
        if (statement["exported"] === null || statement["exported"] === undefined) stars.push(index);
        else exported.set(nameOf(statement["exported"]), `${IMPORTS}[${index}]`);
        blank(statement);
      } else if (statement.type === "ExportNamedDeclaration") {
        const declaration = statement["declaration"] as Node | null;
        if (declaration !== null) {
          edits.push({ at: statement.start, end: declaration.start, text: "" });
          const names = new Set<string>();
          if (declaration.type === "VariableDeclaration")
            for (const declarator of declaration["declarations"] as Node[]) patternNames(declarator["id"], names);
          else names.add((declaration["id"] as Identifier).name);
          for (const name of names) exported.set(name, name);
          continue;
        }
        const from = statement["source"] as { value: unknown } | null;
        const index = from === null ? -1 : sourceIndex(String(from.value));
        for (const specifier of statement["specifiers"] as Node[]) {
          const local = nameOf(specifier["local"]);
          exported.set(
            nameOf(specifier["exported"]),
            index < 0 ? live(local) : `${IMPORTS}[${index}][${JSON.stringify(local)}]`
          );
        }
        blank(statement);
      } else if (statement.type === "ExportDefaultDeclaration") {
        const declaration = statement["declaration"] as Node;
        const id = declaration["id"] as Identifier | null | undefined;
        if ((declaration.type === "FunctionDeclaration" || declaration.type === "ClassDeclaration") && id) {
          edits.push({ at: statement.start, end: declaration.start, text: "" });
          exported.set("default", id.name);
        } else {
          edits.push({ at: statement.start, end: declaration.start, text: `var ${DEFAULT} = ` });
          if (declaration.type === "FunctionDeclaration" || declaration.type === "ClassDeclaration")
            edits.push({ at: declaration.end, end: declaration.end, text: ";" });
          exported.set("default", DEFAULT);
        }
      }
    }

    const shadowed = new Set<string>();
    this.#host.fullAncestor(program, (node, _state, ancestors) => {
      const inner = ancestors
        .slice(0, -1)
        .some(
          (ancestor) =>
            FUNCTION_TYPES.has(ancestor.type) ||
            ancestor.type === "BlockStatement" ||
            ancestor.type === "CatchClause" ||
            ancestor.type === "ClassBody"
        );
      if (node.type === "VariableDeclarator" && inner) patternNames(node["id"], shadowed);
      if (FUNCTION_TYPES.has(node.type)) {
        for (const param of (node["params"] as Node[] | undefined) ?? []) patternNames(param, shadowed);
        if (node.type !== "FunctionDeclaration" || inner) patternNames(node["id"], shadowed);
      }
      if ((node.type === "ClassDeclaration" && inner) || node.type === "ClassExpression")
        patternNames(node["id"], shadowed);
      if (node.type === "CatchClause") patternNames(node["param"], shadowed);
      if (node.type === "MetaProperty" && (node["meta"] as Identifier).name === "import")
        edits.push({ at: node.start, end: node.end, text: META });
    });
    this.#host.fullAncestor(program, (node, _state, ancestors) => {
      if (node.type !== "Identifier") return;
      const name = (node as Identifier).name;
      if (!imported.has(name) || shadowed.has(name) || !isReference(node as Identifier, ancestors)) return;
      const parent = ancestors[ancestors.length - 2];
      if (parent?.type === "ExportSpecifier" || parent?.type === "ImportSpecifier") return;
      if (parent?.type === "Property" && parent["shorthand"] === true) {
        if (parent["value"] !== node || parent["kind"] !== "init") return;
        edits.push({ at: node.start, end: node.end, text: `${name}: ${live(name)}` });
        return;
      }
      edits.push({ at: node.start, end: node.end, text: live(name) });
    });

    edits.sort((a, b) => a.at - b.at || a.end - b.end);
    let body = "";
    let at = 0;
    for (const edit of edits) {
      if (edit.at < at) continue;
      body += source.slice(at, edit.at) + edit.text;
      at = edit.end;
    }
    body += source.slice(at);
    const snapshots = [...imported.keys()]
      .filter((name) => shadowed.has(name))
      .map((name) => `const ${name} = ${live(name)};`)
      .join("");
    const getters = [...exported].map(([name, read]) => `${JSON.stringify(name)}: () => ${read}`).join(", ");
    const wrapped = `(function (${IMPORTS}, ${META}, ${DEFINE}, ${IMPORT}) {"use strict";${DEFINE}({${getters}});${snapshots}${body}\n})`;
    const compiled = this.#compile(this.#host.finish(wrapped, filename), filename);

    const namespaces: object[] = sources.map((specifier) => this.#dependency(specifier, filename));
    const define = (getters: Record<string, () => unknown>): void => {
      for (const index of stars) {
        const star = namespaces[index] ?? {};
        for (const key of Object.keys(star))
          if (key !== "default" && !(key in getters))
            Object.defineProperty(namespace, key, { get: () => Reflect.get(star, key), enumerable: true });
      }
      for (const [key, get] of Object.entries(getters).sort(([a], [b]) => (a < b ? -1 : 1)))
        Object.defineProperty(namespace, key, { get, enumerable: true });
      Object.preventExtensions(namespace);
    };
    compiled(namespaces, this.#host.meta(filename), define, this.#host.dynamicImport(filename));
    return namespace;
  }

  #dependency(specifier: string, parent: string): object {
    const exports = this.#host.require(specifier, parent);
    const file = this.#host.resolveFile(specifier, parent);
    return (file === undefined ? undefined : this.#host.namespaceOf(file)) ?? commonJsNamespace(exports);
  }

  #compile(source: string, filename: string): (...args: unknown[]) => void {
    // `(0, eval)` keeps this a global-scope eval through bundling.
    const fn: unknown = (0, eval)(`${source}\n//# sourceURL=${filename}`);
    if (typeof fn !== "function") throw new TypeError(`${filename} did not compile to a function`);
    return fn as (...args: unknown[]) => void;
  }

  #rejectTopLevelAwait(program: Program, filename: string): void {
    let found = false;
    this.#host.fullAncestor(program, (node, _state, ancestors) => {
      if (found) return;
      const isAwait = node.type === "AwaitExpression" || (node.type === "ForOfStatement" && node["await"] === true);
      if (isAwait && !ancestors.slice(0, -1).some((ancestor) => FUNCTION_TYPES.has(ancestor.type))) found = true;
    });
    if (found) throw new RequireAsyncModuleError(filename);
  }
}
