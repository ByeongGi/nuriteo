// modules (the package.json reader), contextify (compiling CommonJS and vm scripts in this
// realm), and module_wrap. ES modules are linked by the browser through src/esm.ts; what is left
// of module_wrap is the builtin facades and require(esm)'s interop object.
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";

import { libAwaitRewriter } from "../async-context.ts";
import { guestAwaitStore } from "../await-store.ts";
import { compileWrapped, isCallable } from "../builtins.ts";
import { DYNAMIC_IMPORT_HOOK, rewriteDynamicImports } from "../esm.ts";
import { UV_ERRORS } from "../generated/node-data.ts";
import { readWholeFile } from "../kernel.ts";
import type { BindingObject } from "../registry.ts";
import { notImplemented } from "../registry.ts";
import type { Runtime } from "../runtime.ts";
import { requireBuiltin } from "../runtime.ts";
import { bytesOf } from "./buffer.ts";
import { codedError } from "./errors.ts";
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

/** [name, main, type, imports, exports, path, private]: PackageConfig::Serialize in node_modules.cc. */
type PackageTuple = [
  string | undefined,
  string | undefined,
  string,
  string | undefined,
  string | undefined,
  string,
  boolean | undefined
];

/** Where a package.json is read for an import, for the error that names it (node_modules.cc ErrorContext). */
type ErrorContext = { readonly base: string | undefined; readonly specifier: string };

const text = new TextDecoder();

/** std::filesystem::path::parent_path on POSIX paths: "/a/b/" -> "/a/b", "/a/b" -> "/a", "/" -> "/". */
const parentPath = (path: string): string => {
  if (path === "/" || path === "") return path;
  if (path.endsWith("/")) return path.slice(0, -1);
  const cut = path.lastIndexOf("/");
  return cut < 0 ? "" : cut === 0 ? "/" : path.slice(0, cut);
};
const fileName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const joinPackageJson = (dir: string): string => (dir.endsWith("/") ? `${dir}package.json` : `${dir}/package.json`);

const field = (value: unknown): string | undefined => (typeof value === "string" ? value : JSON.stringify(value));

/** The read errors that mean there is no package.json at a path; any other is reported (Node 26). */
const ABSENT = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);

export function modulesBinding(rt: Runtime): BindingObject {
  const { sys } = rt.kernel;
  /** node_modules.cc package_configs_: a path read once; `undefined` marks one with no package.json. */
  const cache = new Map<string, PackageTuple | undefined>();
  const uvErrors = new Map(UV_ERRORS.map(([name, code, message]) => [-code, [name, message] as const]));

  /** THROW_ERR_INVALID_PACKAGE_CONFIG: a plain Error carrying `code`, with node_modules.cc's message. */
  const invalidConfig = (message: string): Error => codedError(Error, "ERR_INVALID_PACKAGE_CONFIG", message);
  const parseFailed = (path: string, context: ErrorContext | undefined): Error => {
    if (context?.base === undefined) return invalidConfig(`Invalid package config ${path}.`);
    const base = context.base.startsWith("file:")
      ? decodeURIComponent(new rt.host.URL(context.base).pathname)
      : context.base;
    return invalidConfig(`Invalid package config ${path} while importing "${context.specifier}" from ${base}.`);
  };

  /**
   * BindingData::ParsePackageJSON: the document must be an object, and a "name" or "type" that is
   * there must be a string; "main" and "private" of the wrong type are left out; "exports" and
   * "imports" stay JSON text unless they are strings; a "type" other than commonjs or module is "none".
   */
  function parse(source: string, path: string, context: ErrorContext | undefined): PackageTuple {
    let parsed: unknown;
    try {
      parsed = JSON.parse(source.charCodeAt(0) === 0xfeff ? source.slice(1) : source);
    } catch {
      throw parseFailed(path, context);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw parseFailed(path, context);
    const json = parsed as Record<string, unknown>;
    const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(json, key);
    if (has("name") && typeof json["name"] !== "string") throw parseFailed(path, context);
    if (has("type") && typeof json["type"] !== "string") throw parseFailed(path, context);
    const structured = (value: unknown): boolean =>
      typeof value === "string" || (typeof value === "object" && value !== null);
    return [
      json["name"] as string | undefined,
      typeof json["main"] === "string" ? json["main"] : undefined,
      json["type"] === "module" || json["type"] === "commonjs" ? json["type"] : "none",
      structured(json["imports"]) ? field(json["imports"]) : undefined,
      structured(json["exports"]) ? field(json["exports"]) : undefined,
      path,
      typeof json["private"] === "boolean" ? json["private"] : undefined
    ];
  }

  /**
   * BindingData::GetPackageJSON. No file, a path through a non-directory, or a directory named
   * package.json is no package config, remembered; any other read failure throws, as does a file
   * that does not parse, and neither is remembered.
   */
  function read(path: string, context?: ErrorContext): PackageTuple | undefined {
    if (cache.has(path)) return cache.get(path);
    let source: string;
    try {
      source = text.decode(readWholeFile(sys, path));
    } catch (error) {
      if (!(error instanceof SyscallError)) throw error;
      const [name, message] = uvErrors.get(error.errno) ?? [undefined, `Unknown system error -${error.errno}`];
      if (name === undefined || !ABSENT.has(name))
        throw invalidConfig(`Cannot read package config ${path}: ${message}.`);
      cache.set(path, undefined);
      return undefined;
    }
    const tuple = parse(source, path, context);
    cache.set(path, tuple);
    return tuple;
  }

  /** BindingData::TraverseParent: parent directories, never "/" itself; a node_modules directory ends it. */
  function nearest(checkPath: string): PackageTuple | undefined {
    for (let current = checkPath; ;) {
      current = parentPath(current);
      if (parentPath(current) === current) return undefined;
      if (fileName(current) === "node_modules") return undefined;
      const found = read(joinPackageJson(current));
      if (found !== undefined) return found;
    }
  }

  /**
   * BindingData::FindNodeModulesPackage (Node 26): the outermost package under node_modules that
   * encloses `checkPath`, when it and every package between are private ("private": true).
   */
  function root(checkPath: string): PackageTuple | undefined {
    let current = checkPath;
    let child = "";
    let grandchild = "";
    let innermost: PackageTuple | undefined;
    for (;;) {
      const parent = parentPath(current);
      if (parent === current) break;
      if (fileName(current) === "node_modules") {
        const packageRoot = fileName(child).startsWith("@") ? grandchild : child;
        if (packageRoot === "") return undefined;
        const found = read(joinPackageJson(packageRoot));
        if (found !== undefined) {
          if (found[6] !== true) return undefined;
          innermost ??= found;
        }
      }
      grandchild = child;
      child = current;
      current = parent;
    }
    return innermost;
  }

  const invalidUrl = (input: string): Error =>
    Object.assign(codedError(TypeError, "ERR_INVALID_URL", "Invalid URL"), { input });

  /**
   * BindingData::GetPackageScopeConfig: ./package.json, then ../package.json, against the resolved
   * URL until a node_modules/package.json or the root; the path last tried when none is found.
   */
  function scope(resolved: string): PackageTuple | string {
    const URLClass = rt.host.URL;
    let url: URL;
    try {
      url = new URLClass("./package.json", new URLClass(resolved));
    } catch {
      throw invalidUrl(resolved);
    }
    const toPath = (at: URL): string => {
      if (at.protocol !== "file:") throw invalidUrl(resolved);
      return decodeURIComponent(at.pathname);
    };
    for (;;) {
      if (url.pathname.endsWith("/node_modules/package.json")) break;
      const found = read(toPath(url), { base: undefined, specifier: resolved });
      if (found !== undefined) return found;
      const lastPathname = url.pathname;
      url = new URLClass("../package.json", url);
      if (url.pathname === lastPathname) break;
    }
    return toPath(url);
  }

  return {
    /** readPackageJSON(path[, isESM, base, specifier]). */
    readPackageJSON(path: string, isEsm?: unknown, base?: unknown, specifier?: unknown) {
      return read(
        path,
        isEsm === true ? { base: typeof base === "string" ? base : undefined, specifier: String(specifier) } : undefined
      );
    },
    /** Node 26: parsePackageJSON(source, jsonPath[, isESM, base, specifier]), for package.json text the caller read. */
    parsePackageJSON(source: unknown, jsonPath: string, isEsm?: unknown, base?: unknown, specifier?: unknown) {
      const raw = typeof source === "string" ? source : text.decode(bytesOf(source as ArrayBufferView));
      return parse(
        raw,
        jsonPath,
        isEsm === true ? { base: typeof base === "string" ? base : undefined, specifier: String(specifier) } : undefined
      );
    },
    getNearestParentPackageJSON: (checkPath: string) => nearest(checkPath),
    getRootPackageJSON: (checkPath: string) => root(checkPath),
    getNearestParentPackageJSONType: (checkPath: string) => nearest(checkPath)?.[2],
    getPackageScopeConfig: (resolved: string) => scope(resolved),
    getPackageType(url: string): string | undefined {
      const found = scope(url);
      return typeof found === "string" ? undefined : found[2];
    },
    compileCacheStatus: ["FAILED", "ENABLED", "ALREADY_ENABLED", "DISABLED"],
    cachedCodeTypes: { kCommonJS: 0, kESM: 1, kStrippedTypeScript: 2 },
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
      acorn().parse(source, {
        ecmaVersion: "latest",
        sourceType,
        allowHashBang: true,
        allowReturnOutsideFunction: sourceType === "script"
      });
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
    const outer = compileWrapped(
      [DYNAMIC_IMPORT_HOOK],
      `return function (${CJS_PARAMETERS.join(", ")}) {${rewritten}\n}`,
      filename
    );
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
      return {
        cachedDataRejected: false,
        sourceMapURL: undefined,
        sourceURL: undefined,
        function: fn,
        canParseAsESM: false
      };
    } catch (error) {
      if (
        shouldDetectModule &&
        error instanceof SyntaxError &&
        !parses(content, "script") &&
        parses(content, "module")
      ) {
        return {
          cachedDataRejected: false,
          sourceMapURL: undefined,
          sourceURL: undefined,
          function: undefined,
          canParseAsESM: true
        };
      }
      throw error;
    }
  }

  const hostDefinedOption = rt.privateSymbols["host_defined_option_symbol"];
  const contextMarker = rt.privateSymbols["contextify_context_private_symbol"];
  if (typeof contextMarker !== "symbol") throw new Error("contextify_context_private_symbol is missing");
  const contexts = new VmContexts(contextMarker, rt.perIsolateSymbols["vm_context_no_contextify"], (source) => {
    try {
      return acorn().parse(source, { ecmaVersion: "latest", sourceType: "script", allowHashBang: true }) as ReturnType<
        ConstructorParameters<typeof VmContexts>[2]
      >;
    } catch {
      return undefined;
    }
  });

  /**
   * A REPL line with its top-level `let`, `const` and `class` made `var`: the engine keeps those to
   * the one eval, where a V8 script leaves them to the next line. Other scripts are untouched.
   */
  const replScript = (code: string): string => {
    type Statement = { type: string; kind?: string; start: number; end: number; id?: { name: string } | null };
    let body: readonly Statement[];
    try {
      body = (acorn().parse(code, { ecmaVersion: "latest", sourceType: "script" }) as { body: readonly Statement[] })
        .body;
    } catch {
      return code;
    }
    let out = "";
    let at = 0;
    for (const statement of body) {
      out += code.slice(at, statement.start);
      const text = code.slice(statement.start, statement.end);
      if (statement.type === "ClassDeclaration" && statement.id) out += `var ${statement.id.name} = ${text};`;
      else if (statement.type === "VariableDeclaration" && (statement.kind === "let" || statement.kind === "const"))
        out += `var${text.slice(statement.kind.length)}`;
      else out += text;
      at = statement.end;
    }
    return out + code.slice(at);
  };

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
      if (context !== null && context !== undefined)
        return contexts.run(context, `${scriptSource(this.#code, this.#filename)}\n//# sourceURL=${this.#filename}`);
      // `(0, eval)` stays an indirect (global-scope) eval through bundling; an alias can be folded into a direct one.
      const indirectEval = (code: string): unknown => (0, eval)(code);
      // repl.js names each line's script so.
      const code = /^REPL\d+$/u.test(this.#filename) ? replScript(this.#code) : this.#code;
      return indirectEval(`${scriptSource(code, this.#filename)}\n//# sourceURL=${this.#filename}`);
    }
    createCachedData(): Uint8Array {
      return new Uint8Array(0);
    }
  }

  return {
    constants: { measureMemory: { mode: { SUMMARY: 0, DETAILED: 1 }, execution: { DEFAULT: 0, EAGER: 1 } } },
    containsModuleSyntax: (code: string) =>
      !compilesAsScript(code) && !parses(code, "script") && parses(code, "module"),
    compileFunctionForCJSLoader: (
      content: string,
      filename: string,
      _isSeaMain: boolean,
      shouldDetectModule: boolean
    ) => compileCommonJS(content, filename, shouldDetectModule),
    compileFunction(
      code: string,
      filename: string,
      _lineOffset: number,
      _columnOffset: number,
      _cachedData: unknown,
      _produce: boolean,
      context: unknown,
      extensions: unknown,
      params: readonly string[] | undefined
    ) {
      if (Array.isArray(extensions) && extensions.length > 0)
        notImplemented("contextify", "compileFunction", "context extensions need a second realm (design 8.5)")();
      if (typeof context === "object" && context !== null) {
        const fn = contexts.run(
          context,
          `(function (${(params ?? []).join(", ")}) {${scriptSource(code, filename)}\n})\n//# sourceURL=${filename}`
        );
        return { function: fn, sourceMapURL: undefined, cachedDataRejected: false };
      }
      return {
        function: compileWrapped(params ?? [], scriptSource(code, filename), filename),
        sourceMapURL: undefined,
        cachedDataRejected: false
      };
    },
    ContextifyScript,
    makeContext: (object: unknown, name: string) => contexts.make(object, name),
    // The engine takes no interrupt inside a script, so there is nothing to watch; the REPL refuses to evaluate unless this says it started.
    startSigintWatchdog: () => true,
    stopSigintWatchdog: () => false,
    watchdogHasPendingSigint: () => false,
    measureMemory: notImplemented("contextify", "measureMemory")
  };
}

/** src/module_wrap.h `ModuleStatus` and `ModulePhase` (Node 26 adds kDeferPhase between source and evaluation). */
const MODULE_STATUS = {
  kUninstantiated: 0,
  kInstantiating: 1,
  kInstantiated: 2,
  kEvaluating: 3,
  kEvaluated: 4,
  kErrored: 5,
  kSourcePhase: 1,
  kDeferPhase: 2,
  kEvaluationPhase: 3
} as const;

export function moduleWrapBinding(rt: Runtime): BindingObject {
  /** Only synthetic modules (builtin facades) work; source text needs the engine's module API in this realm. */
  class ModuleWrap {
    readonly url: string;
    readonly #namespace: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    readonly #evaluate: (() => void) | undefined;
    constructor(url: string, _context: unknown, sourceOrExports: unknown, evaluationSteps?: unknown) {
      this.url = url;
      // check_syntax.js (`node -c`) only wants the module parsed, which acorn can do.
      if (typeof sourceOrExports === "string" && rt.config.options.get("--check") === true) {
        const parse: unknown = Reflect.get(Object(requireBuiltin(rt, "internal/deps/acorn/acorn/dist/acorn")), "parse");
        if (isCallable(parse))
          parse(sourceOrExports, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true });
        return;
      }
      if (!Array.isArray(sourceOrExports))
        throw new EsmNotSupportedError(
          url,
          "Compiling",
          "a worker cannot build a module record from source text (vm.SourceTextModule); modules load through import()"
        );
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
    // Node 26: the realm keeps the function that builds import.meta.resolve. The layer's module
    // runtime (src/esm.ts) makes import.meta itself, so the initializer is never called.
    setImportMetaResolveInitializer() {},
    /** require(esm) of a module with a default export: Node's `__esModule` interop object (src/esm.ts hands over the wrap). */
    createRequiredModuleFacade(wrap: { filename: string }) {
      if (rt.esm === undefined) throw new Error("require(esm) before the ES module runtime was installed");
      return rt.esm.loader.requireModule(wrap.filename, undefined);
    },
    throwIfPromiseRejected() {}
  };
}
