// modules (the package.json reader), contextify (compiling CommonJS and vm scripts in this
// realm), and module_wrap. ES modules are linked by the browser through src/esm.ts; what is left
// of module_wrap is the builtin facades and require(esm)'s interop object.
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";

import { libAwaitRewriter } from "../async-context.ts";
import { guestAwaitStore } from "../await-store.ts";
import { compileWrapped, isCallable } from "../builtins.ts";
import { DYNAMIC_IMPORT_HOOK, rewriteDynamicImports } from "../esm.ts";
import { readWholeFile } from "../kernel.ts";
import type { BindingObject } from "../registry.ts";
import { notImplemented } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { requireBuiltin } from "../runtime.ts";
import { VmContexts } from "./vm-context.ts";

/** Thrown where an ES module would need a module record this realm cannot build: `vm.SourceTextModule`, or a worker with no module service. */
export class EsmNotSupportedError extends Error {
  readonly code = "ERR_NODE_LAYER_ESM_NOT_SUPPORTED";
  readonly specifier: string;
  constructor(specifier: string, how: string, why: string) {
    super(`${how} '${specifier}' is not supported: ${why}`);
    this.name = "EsmNotSupportedError";
    this.specifier = specifier;
  }
}

/** [name, main, type, imports, exports, path]: the shape node_modules.cc hands to package_json_reader.js. */
type PackageTuple = [string | undefined, string | undefined, string, string | null, string | null, string];

const text = new TextDecoder();

const dirname = (path: string): string => {
  const cut = path.replace(/\/+$/, "").lastIndexOf("/");
  return cut <= 0 ? "/" : path.slice(0, cut);
};

const field = (value: unknown): string | null =>
  value === undefined ? null : typeof value === "string" ? value : JSON.stringify(value);

export function modulesBinding(rt: Runtime): BindingObject {
  const { sys } = rt.kernel;
  const cache = new Map<string, PackageTuple | undefined>();

  const invalidConfig = (path: string, detail: string): Error => {
    const codes = Object(Reflect.get(Object(requireBuiltin(rt, "internal/errors")), "codes"));
    const Ctor: unknown = Reflect.get(codes, "ERR_INVALID_PACKAGE_CONFIG");
    const made: unknown = typeof Ctor === "function" ? Reflect.construct(Ctor, [path, undefined, detail]) : undefined;
    return made instanceof Error ? made : new Error(`Invalid package config ${path}.`);
  };

  function read(path: string): PackageTuple | undefined {
    if (cache.has(path)) return cache.get(path);
    let source: string;
    try {
      source = text.decode(readWholeFile(sys, path));
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
      cache.set(path, undefined);
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch (error) {
      throw invalidConfig(path, error instanceof Error ? error.message : String(error));
    }
    const json: Record<string, unknown> = typeof parsed === "object" && parsed !== null ? Object(parsed) : {};
    const type = json["type"] === "module" || json["type"] === "commonjs" ? json["type"] : "none";
    const tuple: PackageTuple = [
      typeof json["name"] === "string" ? json["name"] : undefined,
      typeof json["main"] === "string" ? json["main"] : undefined,
      type,
      field(json["imports"]),
      field(json["exports"]),
      path
    ];
    cache.set(path, tuple);
    return tuple;
  }

  /** Walks up from `checkPath`'s directory; a node_modules directory ends the search. */
  function nearest(checkPath: string): PackageTuple | undefined {
    for (let dir = dirname(checkPath); ; dir = dirname(dir)) {
      if (dir.endsWith("/node_modules")) return undefined;
      const found = read(`${dir === "/" ? "" : dir}/package.json`);
      if (found !== undefined) return found;
      if (dir === "/") return undefined;
    }
  }

  const pathOf = (url: string): string => (url.startsWith("file:") ? decodeURIComponent(new rt.host.URL(url).pathname) : url);

  function scope(resolved: string): PackageTuple | string {
    let candidate = `${dirname(pathOf(resolved))}/package.json`.replace(/^\/\//, "/");
    for (;;) {
      if (candidate.endsWith("node_modules/package.json")) break;
      const found = read(candidate);
      if (found !== undefined) return found;
      const parent = `${dirname(dirname(candidate))}/package.json`.replace(/^\/\//, "/");
      if (parent === candidate) break;
      candidate = parent;
    }
    return candidate;
  }

  return {
    readPackageJSON: (path: string) => read(path),
    getNearestParentPackageJSON: (checkPath: string) => nearest(checkPath),
    getNearestParentPackageJSONType: (checkPath: string) => nearest(checkPath)?.[2] ?? "none",
    getPackageScopeConfig: (resolved: string) => scope(resolved),
    getPackageType(url: string): string | undefined {
      const found = scope(url);
      return typeof found === "string" ? undefined : found[2];
    },
    compileCacheStatus: ["FAILED", "ENABLED", "ALREADY_ENABLED", "DISABLED"],
    cachedCodeTypes: { kCommonJS: 0, kESM: 1, kStrippedTypeScript: 2, kTransformedTypeScript: 3, kTransformedTypeScriptWithSourceMaps: 4 },
    moduleFormats: { kCommonJS: 0, kModule: 1 },
    enableCompileCache: () => [3],
    getCompileCacheDir: () => "",
    flushCompileCache() {},
    getCompileCacheEntry: () => undefined,
    saveCompileCacheEntry() {}
  };
}

const CJS_PARAMETERS = ["exports", "require", "module", "__filename", "__dirname"] as const;

/** Taken when the worker loads, before guest code can replace the global. */
const FunctionConstructor = Function;

export function contextifyBinding(rt: Runtime): BindingObject {
  const acorn = (): { parse: (source: string, options: object) => unknown } => {
    const module = Object(requireBuiltin(rt, "internal/deps/acorn/acorn/dist/acorn"));
    const parse: unknown = Reflect.get(module, "parse");
    if (!isCallable(parse)) throw new Error("acorn has no parse");
    return { parse: (source, options) => parse(source, options) };
  };

  const parses = (source: string, sourceType: "script" | "module"): boolean => {
    try {
      acorn().parse(source, { ecmaVersion: "latest", sourceType, allowHashBang: true, allowReturnOutsideFunction: sourceType === "script" });
      return true;
    } catch {
      return false;
    }
  };

  /** A hashbang line is legal only at the start of a script; the wrapper puts it mid-function. */
  const withoutHashbang = (source: string): string => (source.startsWith("#!") ? `//${source.slice(2)}` : source);

  /**
   * Whether the engine compiles `source` as a CommonJS module body, as node_contextify.cc decides;
   * the body is compiled, never run. Code it accepts acorn accepts as a script too, so only code
   * it refuses needs acorn's two parses.
   */
  const compilesAsScript = (source: string): boolean => {
    try {
      FunctionConstructor(...CJS_PARAMETERS, withoutHashbang(source));
      return true;
    } catch (error) {
      if (error instanceof SyntaxError) return false;
      throw error;
    }
  };

  const awaits = libAwaitRewriter((id) => requireBuiltin(rt, id), "script", guestAwaitStore(rt.kernel.sys));
  const withFrames = (source: string): string => awaits(source) ?? source;

  /** The module function, with `import(` bound to this file's own `import()` when the source has one. */
  const compileModuleFunction = (original: string, filename: string): unknown => {
    const source = withFrames(original);
    const rewritten = rt.esm === undefined ? null : rewriteDynamicImports(source, filename);
    if (rewritten === null || rt.esm === undefined) return compileWrapped(CJS_PARAMETERS, source, filename);
    const outer = compileWrapped([DYNAMIC_IMPORT_HOOK], `return function (${CJS_PARAMETERS.join(", ")}) {${rewritten}\n}`, filename);
    return outer(rt.esm.dynamicImport(filename));
  };

  /** vm and eval code: `import(` resolves from the working directory, through the global hook. */
  const scriptSource = (original: string, filename: string): string => {
    const code = withFrames(original);
    return (rt.esm === undefined ? null : rewriteDynamicImports(code, filename)) ?? code;
  };

  function compileCommonJS(content: string, filename: string, shouldDetectModule: boolean): object {
    const source = withoutHashbang(content);
    try {
      const fn = compileModuleFunction(source, filename);
      return { cachedDataRejected: false, sourceMapURL: undefined, sourceURL: undefined, function: fn, canParseAsESM: false };
    } catch (error) {
      if (shouldDetectModule && error instanceof SyntaxError && !parses(content, "script") && parses(content, "module")) {
        return { cachedDataRejected: false, sourceMapURL: undefined, sourceURL: undefined, function: undefined, canParseAsESM: true };
      }
      throw error;
    }
  }

  const hostDefinedOption = rt.privateSymbols["host_defined_option_symbol"];
  const contextMarker = rt.privateSymbols["contextify_context_private_symbol"];
  if (typeof contextMarker !== "symbol") throw new Error("contextify_context_private_symbol is missing");
  const contexts = new VmContexts(contextMarker, rt.perIsolateSymbols["vm_context_no_contextify"], (source) => {
    try {
      return acorn().parse(source, { ecmaVersion: "latest", sourceType: "script", allowHashBang: true }) as ReturnType<ConstructorParameters<typeof VmContexts>[2]>;
    } catch {
      return undefined;
    }
  });

  class ContextifyScript {
    readonly #code: string;
    readonly #filename: string;
    readonly sourceMapURL = undefined;
    constructor(code: string, filename: string, ...rest: unknown[]) {
      this.#code = code;
      this.#filename = filename;
      // V8 keeps the id of the script's dynamic-import registry where lib/internal/vm.js looks it up.
      if (hostDefinedOption !== undefined) Object.defineProperty(this, hostDefinedOption, { value: rest[5] });
    }
    runInContext(context: unknown): unknown {
      if (context !== null && context !== undefined) return contexts.run(context, `${scriptSource(this.#code, this.#filename)}\n//# sourceURL=${this.#filename}`);
      // `(0, eval)` stays an indirect (global-scope) eval through bundling; an alias can be folded into a direct one.
  const indirectEval = (code: string): unknown => (0, eval)(code);
      return indirectEval(`${scriptSource(this.#code, this.#filename)}\n//# sourceURL=${this.#filename}`);
    }
    createCachedData(): Uint8Array {
      return new Uint8Array(0);
    }
  }

  return {
    constants: { measureMemory: { mode: { SUMMARY: 0, DETAILED: 1 }, execution: { DEFAULT: 0, EAGER: 1 } } },
    containsModuleSyntax: (code: string) => !compilesAsScript(code) && !parses(code, "script") && parses(code, "module"),
    compileFunctionForCJSLoader: (content: string, filename: string, _isSeaMain: boolean, shouldDetectModule: boolean) =>
      compileCommonJS(content, filename, shouldDetectModule),
    compileFunction(code: string, filename: string, _lineOffset: number, _columnOffset: number, _cachedData: unknown, _produce: boolean, context: unknown, extensions: unknown, params: readonly string[] | undefined) {
      if (Array.isArray(extensions) && extensions.length > 0) notImplemented("contextify", "compileFunction", "context extensions need a second realm (design 8.5)")();
      if (typeof context === "object" && context !== null) {
        const fn = contexts.run(context, `(function (${(params ?? []).join(", ")}) {${scriptSource(code, filename)}\n})\n//# sourceURL=${filename}`);
        return { function: fn, sourceMapURL: undefined, cachedDataRejected: false };
      }
      return { function: compileWrapped(params ?? [], scriptSource(code, filename), filename), sourceMapURL: undefined, cachedDataRejected: false };
    },
    ContextifyScript,
    makeContext: (object: unknown, name: string) => contexts.make(object, name),
    startSigintWatchdog() {},
    stopSigintWatchdog: () => false,
    watchdogHasPendingSigint: () => false,
    measureMemory: notImplemented("contextify", "measureMemory")
  };
}

/** src/module_wrap.h `ModuleStatus` and `ModulePhase`. */
const MODULE_STATUS = { kUninstantiated: 0, kInstantiating: 1, kInstantiated: 2, kEvaluating: 3, kEvaluated: 4, kErrored: 5, kSourcePhase: 1, kEvaluationPhase: 2 } as const;

export function moduleWrapBinding(rt: Runtime): BindingObject {
  /** Only synthetic modules (builtin facades) work; source text needs the engine's module API in this realm. */
  class ModuleWrap {
    readonly url: string;
    readonly #namespace: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    readonly #evaluate: (() => void) | undefined;
    constructor(url: string, _context: unknown, sourceOrExports: unknown, evaluationSteps?: unknown) {
      this.url = url;
      if (!Array.isArray(sourceOrExports)) throw new EsmNotSupportedError(url, "Compiling", "a worker cannot build a module record from source text (vm.SourceTextModule); modules load through import()");
      for (const name of sourceOrExports) if (typeof name === "string") this.#namespace[name] = undefined;
      this.#evaluate = isCallable(evaluationSteps) ? () => evaluationSteps.call(this) : undefined;
    }
    instantiate(): void {}
    evaluate(): void {
      this.#evaluate?.();
    }
    setExport(name: string, value: unknown): void {
      this.#namespace[name] = value;
    }
    getNamespace(): object {
      return this.#namespace;
    }
    getStatus(): number {
      return MODULE_STATUS.kEvaluated;
    }
  }
  return {
    ...MODULE_STATUS,
    ModuleWrap,
    setImportModuleDynamicallyCallback() {},
    setInitializeImportMetaObjectCallback() {},
    /** require(esm) of a module with a default export: Node's `__esModule` interop object (src/esm.ts hands over the wrap). */
    createRequiredModuleFacade(wrap: { filename: string }) {
      if (rt.esm === undefined) throw new Error("require(esm) before the ES module runtime was installed");
      return rt.esm.loader.requireModule(wrap.filename, undefined);
    },
    throwIfPromiseRejected() {}
  };
}
