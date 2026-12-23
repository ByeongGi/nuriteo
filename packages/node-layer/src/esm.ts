// ES modules for Node's lib/: the module loader's EsmRuntime stands in for Node's ESM loader,
// and Node's own CommonJS loader is the CommonJsLoader it calls back. Linking is the browser's;
// see packages/module-loader/src/runtime/contract.ts for the two directions.
import { Resolver } from "../../module-loader/src/resolver/resolver.ts";
import { EsmRuntime } from "../../module-loader/src/runtime/runtime.ts";
import type { Filename } from "../../module-loader/src/runtime/contract.ts";
import { syncKernelFs } from "../../module-loader/src/kernel-fs.ts";
import { parseEsm } from "../../module-loader/src/transform/lexers.ts";

import { asyncContextFrame, libAwaitRewriter } from "./async-context.ts";
import { guestAwaitStore } from "./await-store.ts";
import { RequireEsm } from "./require-esm.ts";
import type { RequireEsmHost } from "./require-esm.ts";
import { isCallable } from "./builtins.ts";
import type { Runtime } from "./runtime.ts";
import { requireBuiltin } from "./runtime.ts";

/** `import(specifier, options)` as code compiled for `parent` calls it after the rewrite below. */
export type DynamicImport = (specifier: unknown, options?: unknown) => Promise<object>;

export type NodeEsm = {
  readonly loader: EsmRuntime;
  /** The `import()` hook for code compiled from `parent`; `parent` undefined resolves from the working directory. */
  readonly dynamicImport: (parent: Filename | undefined) => DynamicImport;
  /** The entry point's URL while its evaluation waits on top-level await with the loop idle; Node exits 13 then. */
  readonly unsettledEntry: () => string | undefined;
};

/** The name `import(` becomes: the same width, so columns do not move. */
export const DYNAMIC_IMPORT_HOOK = "__vkd_";

/**
 * What every dynamic import starts with: `import`, then `(` or a comment (whitespace may come
 * between). A source without it has none, so the lexer neither parses it nor exists for it.
 */
const DYNAMIC_IMPORT_START = /import\s*(?:\(|\/[/*])/;

/**
 * Rewrites each `import(` in script source to `__vkd_(`, or returns null when there is none. A
 * worker's native `import()` resolves against the worker's own URL, which is neither Node's
 * semantics nor the guest's filesystem.
 */
export function rewriteDynamicImports(source: string, name: string): string | null {
  if (!DYNAMIC_IMPORT_START.test(source)) return null;
  const parsed = parseEsm(source, name);
  if ("error" in parsed) return null;
  const starts = parsed.imports
    .filter((entry) => entry.type === "dynamic" && entry.phase === null)
    .map((entry) => entry.importStart);
  if (starts.length === 0) return null;
  let out = "";
  let at = 0;
  for (const start of starts) {
    out += source.slice(at, start) + DYNAMIC_IMPORT_HOOK;
    at = start + DYNAMIC_IMPORT_HOOK.length;
  }
  return out + source.slice(at);
}

/** The first guest frame below the caller: a CommonJS file (plain path, as Node names it) or a module (file URL). */
const GUEST_FRAME = /(?:\(|at )(file:\/\/\/[^\s()]+|\/[^\s():]+):\d+:\d+\)?$/;

function callerFile(stack: string | undefined): Filename | undefined {
  for (const line of (stack ?? "").split("\n").slice(2)) {
    const match = GUEST_FRAME.exec(line.trim())?.[1];
    if (match !== undefined) return match.startsWith("file:") ? decodeURIComponent(new URL(match).pathname) : match;
  }
  return undefined;
}

/**
 * `new Function(..., "import(x)")`: in Node the engine resolves that `import()` against the
 * calling script; in a worker, against the worker's URL. prettier's CLI loads its ES module
 * entry this way. The body is compiled inside a function that binds the hook to the caller's
 * file; `this`, `arguments`, the name and the parameters stay the engine's own. The same goes for
 * the AsyncFunction and AsyncGeneratorFunction constructors, whose bodies also get the await rewrite.
 */
function installFunctionImports(
  dynamicImport: (parent: Filename | undefined) => DynamicImport,
  awaits: (source: string) => string | null
): void {
  const NativeFunction = Function;
  const wrapConstructor = (
    Native: FunctionConstructor,
    keyword: string,
    assign: (wrapped: FunctionConstructor) => void
  ): void => {
    const compile = (args: readonly unknown[], caller: Filename | undefined): unknown => {
      const original = args.length === 0 ? "" : String(args[args.length - 1]);
      const parameters = args.slice(0, -1).map(String).join(",");
      // An async body's awaits parse only inside its function; a plain body parses as a script.
      const whole = `(${keyword} anonymous(${parameters}\n) {\n${original}\n})`;
      const withFrames = keyword === "function" ? awaits(original) : awaits(whole);
      const source = withFrames ?? (keyword === "function" ? original : whole);
      const rewritten = rewriteDynamicImports(source, caller ?? "[function]");
      if (rewritten === null && withFrames === null) return Reflect.construct(Native, args);
      if (rewritten === null && keyword === "function")
        return Reflect.construct(Native, [...args.slice(0, -1), source]);
      const code = rewritten ?? source;
      const outer = Reflect.construct(NativeFunction, [
        DYNAMIC_IMPORT_HOOK,
        keyword === "function" ? `return ${keyword} anonymous(${parameters}\n) {\n${code}\n}` : `return ${code}`
      ]) as (hook: DynamicImport) => unknown;
      return outer(dynamicImport(caller));
    };
    const Wrapped = new Proxy(Native, {
      apply: (_target, _this, args: unknown[]) => compile(args, callerFile(new Error().stack)),
      construct: (_target, args: unknown[]) => compile(args, callerFile(new Error().stack)) as object
    });
    assign(Wrapped);
    Object.defineProperty(Native.prototype, "constructor", { value: Wrapped, configurable: true, writable: true });
  };
  wrapConstructor(NativeFunction, "function", (wrapped) =>
    Object.defineProperty(globalThis, "Function", { value: wrapped, configurable: true, writable: true })
  );
  // Reachable only through a function's prototype chain, as in the engine.
  wrapConstructor(
    Object.getPrototypeOf(async function () {}).constructor as FunctionConstructor,
    "async function",
    () => undefined
  );
  wrapConstructor(
    Object.getPrototypeOf(async function* () {}).constructor as FunctionConstructor,
    "async function*",
    () => undefined
  );
}

/** The origin module URLs are fetched from: the worker's own in a browser; a placeholder a Node worker's hooks map back. */
const ORIGIN = typeof location === "object" ? location.origin : "http://vk.invalid";

type CjsModule = { readonly filename?: string | null };
type ModuleClass = {
  _resolveFilename: (
    request: string,
    parent: CjsModule | null | undefined,
    isMain: boolean,
    options?: { paths?: unknown }
  ) => string;
  _load: (request: string, parent: CjsModule | null, isMain: boolean) => unknown;
  _extensions: Record<string, (module: unknown, filename: string) => unknown>;
};

function fileUrlPath(url: string): string {
  return decodeURIComponent(new URL(url).pathname);
}

/**
 * Wires the runtime into Node's lib/ once bootstrap has run and before the entry point does:
 * `Module._resolveFilename` through the shared resolver, `.node` files through
 * `nativeAddonError`, and Node's cascaded ESM loader through the runtime.
 */
export function installEsm(rt: Runtime): NodeEsm {
  const process = rt.process;
  const cwd = (): string => {
    const fn = process["cwd"];
    return isCallable(fn) ? String(fn.call(process)) : "/";
  };
  const evalParent = (): string => `${cwd().replace(/\/$/, "")}/[eval]`;
  const getBuiltinModule = process["getBuiltinModule"];
  const { Module } = Object(requireBuiltin(rt, "internal/modules/cjs/loader")) as { Module: ModuleClass };
  const conditions = rt.config.options.get("--conditions");

  /**
   * A load holds the loop open until it settles, as Node's pending module reads do. A rejection
   * holds it one host task longer: the browser reports an unhandled rejection in a task of its
   * own, which must reach Node's rejection handling before the loop can find itself idle.
   */
  let entry: { readonly url: string; readonly handle: object; settled: boolean; linked: boolean } | undefined;
  let startingEntry: string | undefined;
  const onLoad = <T>(pending: Promise<T>): Promise<T> => {
    const handle = {};
    rt.loop.ref(handle);
    if (startingEntry !== undefined) {
      const started = { url: startingEntry, handle, settled: false, linked: false };
      entry = started;
      pending.then(
        () => (started.settled = true),
        () => (started.settled = true)
      );
    }
    const release = (): void => rt.loop.unref(handle);
    return pending.then(
      (value) => {
        release();
        return value;
      },
      (error: unknown) => {
        rt.host.setTimer(release, 0);
        throw error;
      }
    );
  };

  const moduleAwaits = libAwaitRewriter((id) => requireBuiltin(rt, id), "module", guestAwaitStore(rt.kernel.sys));
  const loader = new EsmRuntime({
    onLoad,
    rewriteSource: (source) => moduleAwaits(source),
    asyncContext: { capture: asyncContextFrame.get, enter: asyncContextFrame.set },
    // Linked means fetched: from here the entry waits only on itself, as Node's would.
    onEntryLinked: () => {
      if (entry === undefined || entry.linked) return;
      entry.linked = true;
      rt.loop.unref(entry.handle);
    },
    fs: syncKernelFs(rt.kernel.sys),
    resolver: new Resolver({ cwd: cwd(), userConditions: Array.isArray(conditions) ? conditions : [] }),
    conditions: Array.isArray(conditions) ? conditions : [],
    origin: ORIGIN,
    commonJs: {
      requireFile: (filename) => Module._load(filename, null, false),
      builtin: (name) => (isCallable(getBuiltinModule) ? getBuiltinModule.call(process, `node:${name}`) : undefined)
    }
  }).install();

  const dynamicImport =
    (parent: Filename | undefined): DynamicImport =>
    (specifier, options) =>
      loader.importModule(String(specifier), parent ?? evalParent(), options);

  Object.defineProperty(globalThis, DYNAMIC_IMPORT_HOOK, {
    value: dynamicImport(undefined),
    configurable: true,
    writable: true
  });
  const awaits = libAwaitRewriter((id) => requireBuiltin(rt, id), "script", guestAwaitStore(rt.kernel.sys));
  const createRequire = (
    Module as unknown as {
      createRequire: (filename: string) => ((id: string) => unknown) & { resolve: (id: string) => string };
    }
  ).createRequire;
  const { readFileSync } = Object(requireBuiltin(rt, "fs")) as {
    readFileSync: (path: string, encoding: string) => string;
  };
  // acorn and acorn-walk load on the first require() of an ES module, as Node loads nothing for it at boot.
  const acornParse = (): ((source: string, options: object) => never) =>
    Reflect.get(Object(requireBuiltin(rt, "internal/deps/acorn/acorn/dist/acorn")), "parse") as (
      source: string,
      options: object
    ) => never;
  const fullAncestor = (): RequireEsmHost["fullAncestor"] =>
    Reflect.get(
      Object(requireBuiltin(rt, "internal/deps/acorn/acorn-walk/dist/walk")),
      "fullAncestor"
    ) as RequireEsmHost["fullAncestor"];
  const requireEsm = new RequireEsm({
    parseModule: (source) => acornParse()(source, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true }),
    fullAncestor: (node, callback) => fullAncestor()(node, callback),
    require: (specifier, parent) => createRequire(parent)(specifier),
    resolveFile: (specifier, parent) => {
      const resolved = createRequire(parent).resolve(specifier);
      return resolved.startsWith("/") ? resolved : undefined;
    },
    namespaceOf: (filename) => loader.namespaceOf(filename),
    register: (filename, namespace) => loader.adopt(filename, namespace),
    meta: (filename) => loader.meta(filename),
    dynamicImport: (filename) => dynamicImport(filename),
    finish: (source, filename) => {
      const withFrames = awaits(source) ?? source;
      return rewriteDynamicImports(withFrames, filename) ?? withFrames;
    }
  });

  installFunctionImports(dynamicImport, awaits);

  const resolveFilename = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, isMain, options) {
    const from = parent?.filename;
    if (
      typeof request !== "string" ||
      options?.paths !== undefined ||
      (parent !== null && parent !== undefined && typeof from !== "string")
    ) {
      return resolveFilename.call(this, request, parent, isMain, options);
    }
    const outcome = loader.resolve({ specifier: request, parent: from ?? undefined, mode: "require" });
    if (outcome.ok && outcome.resolution.kind === "file") return outcome.resolution.path;
    if (!outcome.ok && outcome.failure.code.startsWith("ERR_VK_")) loader.throwFailure(outcome.failure);
    // Builtins, and anything the resolver does not model (a mutated module.paths, extensions a
    // program registered), take Node's own path, which also throws Node's error with its require stack.
    return resolveFilename.call(this, request, parent, isMain, options);
  };
  Module._extensions[".node"] = (_module, filename) => {
    throw loader.nativeAddonError(filename);
  };

  const parentOf = (url: unknown): Filename => {
    if (typeof url !== "string" && !(url instanceof URL)) return evalParent();
    const text = String(url);
    if (!text.startsWith("file:")) return evalParent();
    const path = fileUrlPath(text);
    return path.endsWith("/") ? `${path}[eval]` : path;
  };
  const cascaded = {
    kSourcePhase: 1,
    kEvaluationPhase: 3,
    import(
      specifier: unknown,
      parentURL: unknown,
      attributes: unknown,
      _phase: unknown,
      isEntryPoint: unknown
    ): Promise<object> {
      if (isEntryPoint === true) {
        startingEntry = String(specifier);
        try {
          return loader.runMain(fileUrlPath(startingEntry));
        } finally {
          startingEntry = undefined;
        }
      }
      return loader.importModule(String(specifier), parentOf(parentURL), { with: attributes ?? {} });
    },
    /**
     * Node 26's run_main loads the entry point through this and evaluates it synchronously when it
     * can. This loader evaluates asynchronously, so it always hands back a job: run_main then runs it
     * through runEntryPointWithESMLoader, as Node does for an entry point with top-level await.
     */
    importForEntryPoint(url: string): { run: (isEntryPoint?: boolean) => Promise<object> } {
      return { run: () => cascaded.import(url, undefined, undefined, cascaded.kEvaluationPhase, true) };
    },
    eval(source: string, url: string): Promise<object> {
      return loader.evalModule(source, fileUrlPath(url));
    },
    importSyncForRequire(
      _module: unknown,
      filename: string,
      source: unknown,
      _isMain: unknown,
      _parent: CjsModule | undefined
    ) {
      const namespace =
        loader.namespaceOf(filename) ??
        requireEsm.evaluate(filename, typeof source === "string" ? source : String(readFileSync(filename, "utf8")));
      return { wrap: { url: `file://${filename}`, filename }, namespace };
    },
    waitForAsyncLoaderHookInitialization(): void {},
    register(): never {
      const error = new Error(
        "module.register() needs Node's off-thread loader hooks, which this layer does not run; module.registerHooks() works for require()"
      );
      throw Object.assign(error, { code: "ERR_VK_LOADER_HOOKS_UNSUPPORTED" });
    }
  };
  // Patched when it loads: a worker thread, as in Node, loads the ESM loader only when it imports.
  rt.patchBuiltin("internal/modules/esm/loader", (esmLoader) => {
    esmLoader["getOrInitializeCascadedLoader"] = () => cascaded;
    esmLoader["isCascadedLoaderInitialized"] = () => true;
  });

  return {
    loader,
    dynamicImport,
    unsettledEntry: () => (entry !== undefined && entry.linked && !entry.settled ? entry.url : undefined)
  };
}
