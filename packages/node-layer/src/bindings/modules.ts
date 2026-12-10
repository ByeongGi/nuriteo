// modules (the package.json reader), contextify (compiling CommonJS and vm scripts in this
// realm), and module_wrap. ES modules belong to another unit and fail with EsmNotSupportedError.
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";

import { compileWrapped, isCallable } from "../builtins.ts";
import type { BindingObject } from "../registry.ts";
import { notImplemented } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { requireBuiltin } from "../runtime.ts";

const { at: AT } = SYSCALL_FLAGS;

/** Thrown for `import()`, `.mjs`, and `require()` of an ES module until the ESM loader lands. */
export class EsmNotSupportedError extends Error {
  readonly code = "ERR_NODE_LAYER_ESM_NOT_SUPPORTED";
  readonly specifier: string;
  constructor(specifier: string, how: string) {
    super(`${how} '${specifier}' needs ES module support, which the node layer does not have yet`);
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
      source = text.decode(sys.nuriteo_readfile(AT.AT_FDCWD, path, 0, 1 << 20).buf);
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
/** Six characters, so replacing `import` with it keeps every column. */
const IMPORT_STAND_IN = "__nlI_";

type AcornNode = { readonly type: string; readonly start: number; readonly end: number };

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

  /**
   * Rewrites each `import(...)` call to the stand-in parameter, which rejects with
   * EsmNotSupportedError. Without this the engine would resolve the specifier against the
   * worker's own URL, outside the kernel.
   */
  function guardDynamicImport(source: string): string {
    if (!/\bimport\s*\(/.test(source)) return source;
    const starts: number[] = [];
    const visit = (node: unknown): void => {
      if (typeof node !== "object" || node === null) return;
      if (Array.isArray(node)) {
        node.forEach(visit);
        return;
      }
      const typed: Partial<AcornNode> = node;
      if (typed.type === "ImportExpression" && typeof typed.start === "number") starts.push(typed.start);
      for (const value of Object.values(node)) if (typeof value === "object") visit(value);
    };
    try {
      visit(acorn().parse(source, { ecmaVersion: "latest", sourceType: "script", allowHashBang: true, allowReturnOutsideFunction: true }));
    } catch {
      return source;
    }
    let rewritten = source;
    for (const start of starts.sort((a, b) => b - a)) rewritten = `${rewritten.slice(0, start)}${IMPORT_STAND_IN}${rewritten.slice(start + 6)}`;
    return rewritten;
  }

  // A non-enumerable global, so the rewritten call resolves without an extra wrapper frame.
  Object.defineProperty(globalThis, IMPORT_STAND_IN, {
    value: (specifier: unknown): Promise<never> => Promise.reject(new EsmNotSupportedError(String(specifier), "import()")),
    enumerable: false,
    configurable: true,
    writable: false
  });

  /** A hashbang line is legal only at the start of a script; the wrapper puts it mid-function. */
  const withoutHashbang = (source: string): string => (source.startsWith("#!") ? `//${source.slice(2)}` : source);

  function compileCommonJS(content: string, filename: string, shouldDetectModule: boolean): object {
    const source = guardDynamicImport(withoutHashbang(content));
    try {
      const fn = compileWrapped(CJS_PARAMETERS, source, filename);
      return { cachedDataRejected: false, sourceMapURL: undefined, sourceURL: undefined, function: fn, canParseAsESM: false };
    } catch (error) {
      if (shouldDetectModule && error instanceof SyntaxError && !parses(content, "script") && parses(content, "module")) {
        return { cachedDataRejected: false, sourceMapURL: undefined, sourceURL: undefined, function: undefined, canParseAsESM: true };
      }
      throw error;
    }
  }

  class ContextifyScript {
    readonly #code: string;
    readonly #filename: string;
    readonly sourceMapURL = undefined;
    constructor(code: string, filename: string) {
      this.#code = code;
      this.#filename = filename;
    }
    runInContext(context: unknown): unknown {
      if (context !== null && context !== undefined) notImplemented("contextify", "ContextifyScript.runInContext", "a worker cannot create a second realm (design 8.5)")();
      const indirectEval = eval;
      return indirectEval(`${guardDynamicImport(this.#code)}\n//# sourceURL=${this.#filename}`);
    }
    createCachedData(): Uint8Array {
      return new Uint8Array(0);
    }
  }

  return {
    constants: { measureMemory: { mode: { SUMMARY: 0, DETAILED: 1 }, execution: { DEFAULT: 0, EAGER: 1 } } },
    containsModuleSyntax: (code: string) => !parses(code, "script") && parses(code, "module"),
    compileFunctionForCJSLoader: (content: string, filename: string, _isSeaMain: boolean, shouldDetectModule: boolean) =>
      compileCommonJS(content, filename, shouldDetectModule),
    compileFunction(code: string, filename: string, _lineOffset: number, _columnOffset: number, _cachedData: unknown, _produce: boolean, context: unknown, extensions: unknown, params: readonly string[] | undefined) {
      if (context !== undefined || (Array.isArray(extensions) && extensions.length > 0)) {
        notImplemented("contextify", "compileFunction", "a worker cannot create a second realm (design 8.5)")();
      }
      return { function: compileWrapped(params ?? [], guardDynamicImport(code), filename), sourceMapURL: undefined, cachedDataRejected: false };
    },
    ContextifyScript,
    makeContext: notImplemented("contextify", "makeContext", "a worker cannot create a second realm (design 8.5)"),
    startSigintWatchdog() {},
    stopSigintWatchdog: () => false,
    watchdogHasPendingSigint: () => false,
    measureMemory: notImplemented("contextify", "measureMemory")
  };
}

/** src/module_wrap.h `ModuleStatus` and `ModulePhase`. */
const MODULE_STATUS = { kUninstantiated: 0, kInstantiating: 1, kInstantiated: 2, kEvaluating: 3, kEvaluated: 4, kErrored: 5, kSourcePhase: 1, kEvaluationPhase: 2 } as const;

export function moduleWrapBinding(): BindingObject {
  /** Only synthetic modules (builtin facades) work; source text needs the engine's module API in this realm. */
  class ModuleWrap {
    readonly url: string;
    readonly #namespace: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    readonly #evaluate: (() => void) | undefined;
    constructor(url: string, _context: unknown, sourceOrExports: unknown, evaluationSteps?: unknown) {
      this.url = url;
      if (!Array.isArray(sourceOrExports)) throw new EsmNotSupportedError(url, "Loading the ES module");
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
    createRequiredModuleFacade(wrap: { url?: string }) {
      throw new EsmNotSupportedError(wrap.url ?? "module", "require() of the ES module");
    },
    throwIfPromiseRejected() {}
  };
}
