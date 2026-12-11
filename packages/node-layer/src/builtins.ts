import type { BuiltinFunction } from "./runtime.ts";

/** Node's lib/ as the worker loads it: module id to source text. */
export type BuiltinSources = Readonly<Record<string, string>>;

/** The parameter lists node_builtins.cc gives each kind of builtin. */
function parametersOf(id: string): readonly string[] {
  if (id === "internal/bootstrap/realm") return ["process", "getLinkedBinding", "getInternalBinding", "primordials"];
  if (id.startsWith("internal/per_context/")) return ["exports", "primordials", "privateSymbols", "perIsolateSymbols"];
  if (id.startsWith("internal/main/") || id.startsWith("internal/bootstrap/")) return ["process", "require", "internalBinding", "primordials"];
  return ["exports", "require", "module", "process", "internalBinding", "primordials"];
}

/**
 * Compiles `source` as a function with `parameters`, with the wrapper on the source's first line
 * so stack traces keep the file's own line numbers, and names it `sourceURL` in stacks.
 */
export function compileWrapped(parameters: readonly string[], source: string, sourceURL: string): BuiltinFunction {
  // `(0, eval)` stays an indirect (global-scope) eval through bundling; an alias can be folded into a direct one.
  const indirectEval = (code: string): unknown => (0, eval)(code);
  const compiled: unknown = indirectEval(`(function (${parameters.join(", ")}) {${source}\n})\n//# sourceURL=${sourceURL}`);
  if (!isCallable(compiled)) throw new TypeError(`${sourceURL} did not compile to a function`);
  return compiled;
}

/** Any JS function accepts any arguments, so `typeof` is the whole check. */
export function isCallable(value: unknown): value is BuiltinFunction {
  return typeof value === "function";
}

export class Builtins {
  readonly ids: readonly string[];
  readonly #sources: BuiltinSources;
  readonly #compiled: string[] = [];

  constructor(sources: BuiltinSources) {
    this.#sources = sources;
    this.ids = Object.keys(sources);
  }

  compile(id: string): BuiltinFunction {
    const source = this.#sources[id];
    if (source === undefined) throw new Error(`No such built-in module: ${id}`);
    this.#compiled.push(id);
    return compileWrapped(parametersOf(id), source, `node:${id}`);
  }

  /** Module ids compiled so far, in order. */
  compiled(): readonly string[] {
    return this.#compiled;
  }
}
