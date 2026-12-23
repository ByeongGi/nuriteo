/**
 * The worker side of the loader: the hooks transformed modules call through
 * `globalThis.__vk_rt`, and the EsmLoader half of the contract with the CommonJS loader.
 * Module linking itself is the browser's; this file only decides URLs at call time, builds
 * `import.meta`, and keeps the namespaces `require(esm)` needs.
 */
import type { SyncFs } from "../fs.ts";
import { runSync } from "../fs.ts";
import { importTarget } from "../import-target.ts";
import type { ImportAttributes } from "../import-target.ts";
import { dirname, pathToFileUrl } from "../paths.ts";
import { toError } from "../resolver/errors.ts";
import type { ResolutionFailure } from "../resolver/errors.ts";
import type { Resolver, ResolveOutcome, ResolveRequest } from "../resolver/resolver.ts";
import { substitutionEnvironment } from "../substitution/table.ts";
import { renderEsm, scanEsm } from "../transform/esm.ts";
import type { StaticTarget } from "../transform/esm.ts";
import { parseEsm } from "../transform/lexers.ts";
import { rewriteDataModule } from "../transform/source-rewrite.ts";
import type { SourceRewrite } from "../transform/source-rewrite.ts";
import { moduleUrl, parseModuleUrl, UNRESOLVED_PREFIX } from "../urls.ts";
import type { CommonJsLoader, EsmLoader, Filename } from "./contract.ts";

export type ImportMetaObject = {
  url: string;
  filename: string;
  dirname: string;
  main: boolean;
  resolve(specifier: string): string;
};

export class RequireEsmNotLoadedError extends Error {
  readonly code = "ERR_VK_REQUIRE_ESM_NOT_LOADED";
  constructor(filename: Filename, parent: Filename | undefined) {
    super(
      `require() of ES module ${filename}${parent === undefined ? "" : ` from ${parent}`} found it not yet loaded in this process. ` +
        "The browser links ES modules asynchronously, so require() returns only a module loaded before the requiring code ran; " +
        'the loader preloads those named by a literal require("...") in code it serves, and this require was not one of them. ' +
        `To fix it, start Node with --import ${filename}, or import() the module before this require runs.`
    );
    this.name = "Error";
  }
}

/** The calls generated code makes; see transform/esm.ts and transform/facades.ts for the call sites. */
export type RuntimeHooks = {
  readonly dynamicImport: (specifier: unknown, options: unknown, parent: Filename) => Promise<object>;
  readonly meta: (parent: Filename) => ImportMetaObject;
  readonly register: (path: Filename, namespace: object) => void;
  readonly linked: () => void;
  readonly commonJsNamespace: (path: Filename, names: readonly string[]) => unknown[];
  readonly builtinNamespace: (name: string, names: readonly string[]) => unknown[];
  readonly requireJson: (path: Filename) => unknown;
  readonly instantiateWasm: (
    url: string,
    imports: WebAssembly.Imports
  ) => Promise<WebAssembly.WebAssemblyInstantiatedSource>;
  /** Starts a module body (or a CommonJS facade's require) in the async context of the `import()` evaluating it. */
  readonly enter: () => void;
  /** Counts a load the served code started itself (a prelink's imports) as pending until it settles. */
  readonly loading: <T>(pending: Promise<T>) => Promise<T>;
};

export type RuntimeOptions = {
  readonly fs: SyncFs;
  /** Resolves with `conditions` among its user conditions. */
  readonly resolver: Resolver;
  /** The process's user conditions (`--conditions`), which the module service resolves the graph's static imports with. */
  readonly conditions?: readonly string[];
  readonly commonJs: CommonJsLoader;
  /** Origin the virtual URLs are fetched from; the worker's own by default. */
  readonly origin?: string;
  /**
   * Called with every load the runtime starts (`import()` from any module, an entry point,
   * evaluated source), so an embedder with its own event loop can stay alive until it settles.
   * Returns the promise the caller gets: a handler attached to `pending` marks it handled, so an
   * embedder that watches it hands back a derived promise, whose rejection stays unhandled
   * until guest code handles it.
   */
  readonly onLoad?: <T>(pending: Promise<T>) => Promise<T>;
  /**
   * Called when the entry point's graph is linked and starts to evaluate, if that happens after
   * `runMain` and the worker had evaluated no graph before. A promise still pending then waits
   * on top-level await, not on the network.
   */
  readonly onEntryLinked?: () => void;
  /** Applied to source evaluated as a module and to `data:` modules imported from this worker. */
  readonly rewriteSource?: SourceRewrite;
  /**
   * The embedder's async context (the node layer's AsyncLocalStorage frame): read when `import()`
   * is called and put back when a module of the graph it loads starts to evaluate, as V8 runs a
   * dynamic import's evaluation in the context of its call. With several imports pending, the
   * latest one's context is used.
   */
  readonly asyncContext?: { readonly capture: () => unknown; readonly enter: (context: unknown) => void };
};

// Node's bootstrap replaces these globals with its own; the runtime keeps the host's.
const hostFetch = globalThis.fetch.bind(globalThis);
const HostUrl = globalThis.URL;

const LINK_ERROR = new RegExp(`'(${UNRESOLVED_PREFIX}[^']*)'`);

/** A link failure caused by an unresolved import, as the Node error it stands for; anything else unchanged. */
export function translateLinkError(error: unknown): unknown {
  if (!(error instanceof SyntaxError)) return error;
  const match = LINK_ERROR.exec(error.message)?.[1];
  // The engine gives a link error no stack; Node prints at least the name and message.
  if (match === undefined)
    return error.stack === undefined || error.stack === ""
      ? Object.assign(error, { stack: `${error.name}: ${error.message}` })
      : error;
  const url = new HostUrl(match, "http://vk.invalid");
  const target = parseModuleUrl(url.pathname, url.search);
  return target?.kind === "unresolved" ? toError(target.failure) : error;
}

function attributesOf(options: unknown): ImportAttributes {
  if (options === undefined) return [];
  if (typeof options !== "object" || options === null)
    throw new TypeError("The second argument of import() must be an object");
  const attributes: unknown = Reflect.get(options, "with") ?? Reflect.get(options, "assert");
  if (attributes === undefined) return [];
  if (typeof attributes !== "object" || attributes === null)
    throw new TypeError("The 'with' option of import() must be an object");
  return Object.entries(attributes).map(([key, value]) => {
    if (typeof value !== "string") throw new TypeError(`Import attribute value must be a string`);
    return [key, value] as const;
  });
}

function propertyValues(target: unknown, names: readonly string[]): unknown[] {
  const isObject = (typeof target === "object" && target !== null) || typeof target === "function";
  return names.map((name) => {
    if (!isObject || !Object.prototype.hasOwnProperty.call(target, name)) return undefined;
    try {
      return Reflect.get(target, name);
    } catch {
      return undefined;
    }
  });
}

/**
 * What Node 24's `require()` returns for an ES module with a default export: a module-like
 * object with the same live bindings plus `__esModule: true`, so transpiled CommonJS reads
 * `.default` as the default export.
 */
function esModuleInterop(namespace: object): object {
  const interop: object = Object.create(null);
  for (const key of [...Object.keys(namespace), "__esModule"].sort()) {
    Object.defineProperty(
      interop,
      key,
      key === "__esModule"
        ? { value: true, enumerable: true }
        : { get: () => Reflect.get(namespace, key), enumerable: true }
    );
  }
  Object.defineProperty(interop, Symbol.toStringTag, { value: "Module" });
  return Object.freeze(interop);
}

export class EsmRuntime implements EsmLoader {
  readonly substitutionEnv: Readonly<Record<string, string>>;
  readonly #fs: SyncFs;
  readonly #resolver: Resolver;
  readonly #commonJs: CommonJsLoader;
  readonly #origin: string;
  readonly #conditions: readonly string[];
  readonly #onLoad: <T>(pending: Promise<T>) => Promise<T>;
  readonly #onEntryLinked: () => void;
  readonly #rewriteSource: SourceRewrite | undefined;
  readonly #asyncContext: RuntimeOptions["asyncContext"];
  readonly #pendingContexts: { readonly context: unknown }[] = [];
  #linked = false;
  readonly #namespaces = new Map<Filename, object>();
  readonly #metas = new Map<Filename, ImportMetaObject>();
  readonly #interop = new Map<Filename, object>();
  /** Modules the CommonJS side evaluated for `require()` rather than the browser; `import()` of one returns it. */
  readonly #adopted = new Set<Filename>();
  #main: Filename | undefined;

  constructor(options: RuntimeOptions) {
    this.#fs = options.fs;
    this.#resolver = options.resolver;
    this.#commonJs = options.commonJs;
    this.#origin = options.origin ?? globalThis.location.origin;
    this.#conditions = options.conditions ?? [];
    this.#onLoad = options.onLoad ?? ((pending) => pending);
    this.#onEntryLinked = options.onEntryLinked ?? (() => undefined);
    this.#rewriteSource = options.rewriteSource;
    this.#asyncContext = options.asyncContext;
    this.substitutionEnv =
      this.#resolver.substitutions === null ? {} : substitutionEnvironment(this.#resolver.substitutions);
  }

  /** Makes the hooks reachable from transformed modules. Call once per worker, before the first import. */
  install(): this {
    // Not enumerable: Node's test/common reports every enumerable global it does not know as a leak.
    Object.defineProperty(globalThis, "__vk_rt", {
      value: this.hooks(),
      configurable: true,
      writable: true,
      enumerable: false
    });
    return this;
  }

  /** The object transformed code calls as `__vk_rt`. */
  hooks(): RuntimeHooks {
    return {
      dynamicImport: (specifier: unknown, options: unknown, parent: string) =>
        this.importModule(String(specifier), parent, options),
      meta: (parent: string) => this.meta(parent),
      register: (path: string, namespace: object) => {
        this.#namespaces.set(path, namespace);
      },
      enter: () => this.#enter(),
      linked: () => {
        this.#linked = true;
        if (this.#main !== undefined) this.#onEntryLinked();
      },
      commonJsNamespace: (path: string, names: readonly string[]) => {
        this.#enter();
        const exports = this.#commonJs.requireFile(path);
        return [exports, ...propertyValues(exports, names)];
      },
      builtinNamespace: (name: string, names: readonly string[]) => {
        const builtin = this.#commonJs.builtin(name);
        return [builtin, ...propertyValues(builtin, names)];
      },
      requireJson: (path: string) => this.#commonJs.requireFile(path),
      instantiateWasm: (url: string, imports: WebAssembly.Imports) =>
        WebAssembly.instantiateStreaming(hostFetch(new HostUrl(url, this.#origin)), imports),
      loading: (pending) => this.#onLoad(pending)
    };
  }

  resolve(request: ResolveRequest): ResolveOutcome {
    return this.#resolver.resolveSync(request, this.#fs);
  }

  throwFailure(failure: ResolutionFailure): never {
    throw toError(failure);
  }

  meta(parent: Filename): ImportMetaObject {
    const cached = this.#metas.get(parent);
    if (cached !== undefined) return cached;
    const meta: ImportMetaObject = {
      dirname: dirname(parent),
      filename: parent,
      main: parent === this.#main,
      // Node 24 takes a second, parent argument only behind --experimental-import-meta-resolve.
      resolve: (specifier) => this.#metaResolve(String(specifier), parent),
      url: pathToFileUrl(parent).href
    };
    this.#metas.set(parent, meta);
    return meta;
  }

  /** `import.meta.resolve`: Node returns the URL of a missing file rather than throwing. */
  #metaResolve(specifier: string, parent: Filename): string {
    const outcome = this.resolve({ specifier, parent, mode: "import" });
    if (!outcome.ok) {
      const { failure } = outcome;
      if (
        (failure.code === "ERR_MODULE_NOT_FOUND" || failure.code === "ERR_UNSUPPORTED_DIR_IMPORT") &&
        failure.url !== undefined
      )
        return failure.url;
      throw toError(failure);
    }
    const { resolution } = outcome;
    if (resolution.kind === "builtin") return `node:${resolution.name}`;
    if (resolution.kind === "url") return resolution.url;
    const url = pathToFileUrl(resolution.path);
    url.search = resolution.search;
    url.hash = resolution.hash;
    return url.href;
  }

  importModule(specifier: string, parent: Filename | undefined, options?: unknown): Promise<object> {
    return this.#started(this.#importModule(specifier, parent, options, this.#asyncContext?.capture()));
  }

  #started<T>(pending: Promise<T>): Promise<T> {
    return this.#onLoad(pending);
  }

  #enter(): void {
    const latest = this.#pendingContexts[this.#pendingContexts.length - 1];
    if (latest !== undefined) this.#asyncContext?.enter(latest.context);
  }

  /** Keeps `context`, the caller's async context when it called, for the modules `load` evaluates, until it settles. */
  async #inContext<T>(context: unknown, load: () => Promise<T>): Promise<T> {
    if (this.#asyncContext === undefined) return load();
    const entry = { context };
    this.#pendingContexts.push(entry);
    try {
      return await load();
    } finally {
      this.#pendingContexts.splice(this.#pendingContexts.indexOf(entry), 1);
    }
  }

  async #importModule(
    specifier: string,
    parent: Filename | undefined,
    options: unknown,
    context: unknown
  ): Promise<object> {
    const attributes = attributesOf(options);
    const outcome = this.resolve({ specifier, parent, mode: "import" });
    if (!outcome.ok) throw toError(outcome.failure);
    const { resolution } = outcome;
    if (resolution.kind === "file" && resolution.search === "" && this.#adopted.has(resolution.path))
      return this.#namespaces.get(resolution.path) ?? {};
    const target = importTarget(resolution, attributes, null, this.#conditions);
    if (target.kind === "failure") throw toError(target.failure);
    try {
      const url = new HostUrl(await rewriteDataModule(target.url, this.#rewriteSource), this.#origin).href;
      return await this.#inContext(context, () => import(url));
    } catch (error) {
      throw translateLinkError(error);
    }
  }

  /**
   * `source` as an ES module whose imports resolve from `parent`, as `node --input-type=module -e`
   * runs it. It is rendered here, with absolute URLs, and imported as a `data:` URL: nothing on
   * the filesystem serves it.
   */
  evalModule(source: string, parent: Filename): Promise<object> {
    return this.#started(this.#evalModule(source, parent, this.#asyncContext?.capture()));
  }

  async #evalModule(original: string, parent: Filename, context: unknown): Promise<object> {
    const source = (await this.#rewriteSource?.(original, parent)) ?? original;
    const parsed = parseEsm(source, parent);
    let code = source;
    if (!("error" in parsed)) {
      const scan = scanEsm(parsed.imports);
      const targets = scan.statics.map((site): StaticTarget => {
        const outcome = this.resolve({ specifier: site.specifier, parent, mode: "import" });
        const target = outcome.ok
          ? importTarget(outcome.resolution, site.attributes ?? [], site.phase, this.#conditions)
          : ({ kind: "failure", failure: outcome.failure } as const);
        const url = target.kind === "url" ? target.url : moduleUrl({ kind: "unresolved", failure: target.failure });
        return {
          url: url.startsWith("data:") ? url : new HostUrl(url, this.#origin).href,
          blankAttributes: target.kind === "url" && target.blankAttributes
        };
      });
      for (const [at, target] of targets.entries())
        if (target.url.startsWith("data:"))
          targets[at] = { ...target, url: await rewriteDataModule(target.url, this.#rewriteSource) };
      code = renderEsm(source, scan, targets, { path: parent, url: null, prelink: null });
    }
    try {
      const url = `data:text/javascript;charset=utf-8,${encodeURIComponent(code)}`;
      return await this.#inContext(context, () => import(url));
    } catch (error) {
      throw translateLinkError(error);
    }
  }

  /** Whether `onEntryLinked` can still fire: no graph evaluated in this worker before the entry's. */
  get entryLinkObservable(): boolean {
    return !this.#linked;
  }

  runMain(filename: Filename): Promise<object> {
    this.#main = filename;
    return this.#started(this.#runMain(filename));
  }

  async #runMain(filename: Filename): Promise<object> {
    try {
      return await import(
        new HostUrl(
          moduleUrl({ kind: "module", path: filename, search: "", conditions: this.#conditions }),
          this.#origin
        ).href
      );
    } catch (error) {
      throw translateLinkError(error);
    }
  }

  /** The namespace of an ES module this worker evaluated, by either path. */
  namespaceOf(filename: Filename): object | undefined {
    return this.#namespaces.get(filename);
  }

  /** Records a module the CommonJS side evaluated itself for `require()`, before its body runs. */
  adopt(filename: Filename, namespace: object): void {
    this.#namespaces.set(filename, namespace);
    this.#adopted.add(filename);
  }

  requireNamespace(filename: Filename, parent: Filename | undefined): object {
    const namespace = this.#namespaces.get(filename);
    if (namespace === undefined) throw new RequireEsmNotLoadedError(filename, parent);
    return namespace;
  }

  requireModule(filename: Filename, parent: Filename | undefined): unknown {
    const namespace = this.requireNamespace(filename, parent);
    if (Object.prototype.hasOwnProperty.call(namespace, "module.exports"))
      return Reflect.get(namespace, "module.exports");
    if (!Object.prototype.hasOwnProperty.call(namespace, "default")) return namespace;
    let interop = this.#interop.get(filename);
    if (interop === undefined) {
      interop = esModuleInterop(namespace);
      this.#interop.set(filename, interop);
    }
    return interop;
  }

  nativeAddonError(filename: Filename): Error {
    const scope = runSync(this.#resolver.packageScope(filename), this.#fs);
    const name = scope?.name;
    const entry = name === undefined ? undefined : this.#resolver.substitutions?.get(name);
    const owner =
      name === undefined ? "" : ` (package ${name}${scope?.version === undefined ? "" : `@${scope.version}`})`;
    const why =
      entry !== undefined
        ? `"${name}" should have been replaced by "${entry.replacement.package}" at resolution; something required its native file directly.`
        : name === undefined
          ? "No package owns it, so no substitute applies."
          : `"${name}" has no entry in the substitution table, so it runs here only if it falls back to a wasm build on its own.`;
    return Object.assign(
      new Error(`Cannot load native addon ${filename}${owner}: native addons cannot run in the browser kernel. ${why}`),
      { code: "ERR_DLOPEN_FAILED" }
    );
  }

  /** Namespaces registered so far; for tests and measurements. */
  get registeredModules(): number {
    return this.#namespaces.size;
  }
}
