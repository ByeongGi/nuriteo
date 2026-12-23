// vm contexts without a second realm. A worker cannot create one synchronously, so a context is its
// contextified object put in front of this realm's scope with `with`: free names read and write
// the object, the ECMAScript globals come from this realm, and the worker's own globals (process,
// fetch, ...) stay out of reach. It is not isolation: the intrinsics are shared, so a script that
// patches Array.prototype patches it for the process too (design 8.5).

import { ASYNC_CONTEXT_HOOKS } from "../async-context.ts";
import { DYNAMIC_IMPORT_HOOK } from "../esm.ts";

/** The global names a fresh V8 context has: ECMA-262 and ECMA-402, plus WebAssembly. */
const INTRINSICS = new Set([
  "globalThis",
  "Infinity",
  "NaN",
  "undefined",
  "eval",
  "isFinite",
  "isNaN",
  "parseFloat",
  "parseInt",
  "decodeURI",
  "decodeURIComponent",
  "encodeURI",
  "encodeURIComponent",
  "escape",
  "unescape",
  "AggregateError",
  "Array",
  "ArrayBuffer",
  "Atomics",
  "BigInt",
  "BigInt64Array",
  "BigUint64Array",
  "Boolean",
  "DataView",
  "Date",
  "Error",
  "EvalError",
  "FinalizationRegistry",
  "Float16Array",
  "Float32Array",
  "Float64Array",
  "Function",
  "Int8Array",
  "Int16Array",
  "Int32Array",
  "Iterator",
  "JSON",
  "Map",
  "Math",
  "Number",
  "Object",
  "Promise",
  "Proxy",
  "RangeError",
  "ReferenceError",
  "Reflect",
  "RegExp",
  "Set",
  "SharedArrayBuffer",
  "String",
  "Symbol",
  "SyntaxError",
  "TypeError",
  "Uint8Array",
  "Uint8ClampedArray",
  "Uint16Array",
  "Uint32Array",
  "URIError",
  "WeakMap",
  "WeakRef",
  "WeakSet",
  "Intl",
  "WebAssembly"
]);

/** Names the runner below binds for itself; a script cannot see them through the context. */
const RUNNER = "__vk_vm_";

/**
 * Runs `code` with the context in front of the scope. Top-level `var` and function declarations of
 * a direct eval land in the runner's scope, so their final values are copied onto the context
 * afterwards, as a context's global object would hold them.
 */
const runner = Function(
  `${RUNNER}scope`,
  `${RUNNER}code`,
  `${RUNNER}names`,
  `with (${RUNNER}scope) { var ${RUNNER}result = eval(${RUNNER}code); return [${RUNNER}result, eval(${RUNNER}names)]; }`
) as (this: object, scope: object, code: string, names: string) => [unknown, unknown[]];

type Parse = (source: string) =>
  | {
      body: readonly {
        type: string;
        kind?: string;
        id?: { name: string } | null;
        declarations?: readonly { id: unknown }[];
      }[];
    }
  | undefined;

function patternNames(pattern: unknown, into: string[]): void {
  if (typeof pattern !== "object" || pattern === null) return;
  const node = pattern as {
    type: string;
    name?: string;
    elements?: unknown[];
    properties?: { value?: unknown; argument?: unknown }[];
    left?: unknown;
    argument?: unknown;
  };
  if (node.type === "Identifier" && node.name !== undefined) into.push(node.name);
  else if (node.type === "ArrayPattern") for (const element of node.elements ?? []) patternNames(element, into);
  else if (node.type === "ObjectPattern")
    for (const property of node.properties ?? []) patternNames(property.value ?? property.argument, into);
  else if (node.type === "AssignmentPattern") patternNames(node.left, into);
  else if (node.type === "RestElement") patternNames(node.argument, into);
}

/** The names a script's top level declares with `var` or `function`. */
function declaredNames(code: string, parse: Parse): string[] {
  const program = parse(code);
  const names: string[] = [];
  for (const statement of program?.body ?? []) {
    if (statement.type === "FunctionDeclaration" && statement.id) names.push(statement.id.name);
    if (statement.type === "VariableDeclaration" && statement.kind === "var")
      for (const declarator of statement.declarations ?? []) patternNames(declarator.id, names);
  }
  return names;
}

export class VmContexts {
  readonly #marker: symbol;
  readonly #noContextify: unknown;
  readonly #parse: Parse;
  readonly #scopes = new WeakMap<object, { readonly proxy: object; hidden: ReadonlySet<string> }>();
  /**
   * The hooks the layer's rewrites put in guest code. They resolve past the context to this realm's
   * globals: the async context frame is per isolate in V8, so it crosses contexts there too.
   */
  readonly #hooks = new Set([...ASYNC_CONTEXT_HOOKS, DYNAMIC_IMPORT_HOOK]);

  /** `marker` is contextify_context_private_symbol, which lib/internal/vm.js reads to tell a context. */
  constructor(marker: symbol, noContextify: unknown, parse: Parse) {
    this.#marker = marker;
    this.#noContextify = noContextify;
    this.#parse = parse;
  }

  make(object: unknown, name: string): object {
    const context = object === this.#noContextify || typeof object !== "object" || object === null ? {} : object;
    Object.defineProperty(context, this.#marker, { value: { name }, enumerable: false, configurable: true });
    const entry: { proxy: object; hidden: ReadonlySet<string> } = { proxy: {}, hidden: new Set() };
    entry.proxy = new Proxy(context, {
      has: (_target, key) =>
        typeof key === "string" && !key.startsWith(RUNNER) && !this.#hooks.has(key) && !entry.hidden.has(key),
      get: (target, key, receiver) => {
        if (typeof key !== "string" || Reflect.has(target, key)) return Reflect.get(target, key, receiver);
        if (key === "globalThis") return entry.proxy;
        return INTRINSICS.has(key) ? Reflect.get(globalThis, key) : undefined;
      }
    });
    this.#scopes.set(context, entry);
    return context;
  }

  /** `code` evaluated as a script whose global object is `context`; its completion value. */
  run(context: object, code: string): unknown {
    const entry = this.#scopes.get(context);
    if (entry === undefined) throw new TypeError("not a vm context made by this process");
    const names = declaredNames(code, this.#parse);
    const previous = entry.hidden;
    entry.hidden = new Set(names);
    try {
      const [result, values] = Reflect.apply(runner, entry.proxy, [entry.proxy, code, `[${names.join(",")}]`]);
      names.forEach((name, index) => Reflect.set(context, name, values[index]));
      return result;
    } finally {
      entry.hidden = previous;
    }
  }
}
