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
      `require() of ES module ${filename}${parent === undefined ? "" : ` from ${parent}`} is not supported until the module has been imported in this worker: ` +
        "the browser links ES modules asynchronously, so require() cannot load one synchronously. import() it first, or require a CommonJS build."
    );
    this.name = "Error";
  }
}

/** The calls generated code makes; see transform/esm.ts and transform/facades.ts for the call sites. */
export type RuntimeHooks = {
  readonly dynamicImport: (specifier: unknown, options: unknown, parent: Filename) => Promise<object>;
  readonly meta: (parent: Filename) => ImportMetaObject;
  readonly register: (path: Filename, namespace: object) => void;
  readonly commonJsNamespace: (path: Filename, names: readonly string[]) => unknown[];
  readonly builtinNamespace: (name: string, names: readonly string[]) => unknown[];
  readonly requireJson: (path: Filename) => unknown;
  readonly instantiateWasm: (url: string, imports: WebAssembly.Imports) => Promise<WebAssembly.WebAssemblyInstantiatedSource>;
};

export type RuntimeOptions = {
  readonly fs: SyncFs;
  readonly resolver: Resolver;
  readonly commonJs: CommonJsLoader;
  /** Origin the virtual URLs are fetched from; the worker's own by default. */
  readonly origin?: string;
};

const LINK_ERROR = new RegExp(`'(${UNRESOLVED_PREFIX}[^']*)'`);

/** A link failure caused by an unresolved import, as the Node error it stands for; anything else unchanged. */
export function translateLinkError(error: unknown): unknown {
  if (!(error instanceof SyntaxError)) return error;
  const match = LINK_ERROR.exec(error.message)?.[1];
  if (match === undefined) return error;
  const url = new URL(match, "http://vk.invalid");
  const target = parseModuleUrl(url.pathname, url.search);
  return target?.kind === "unresolved" ? toError(target.failure) : error;
}

function attributesOf(options: unknown): ImportAttributes {
  if (options === undefined) return [];
  if (typeof options !== "object" || options === null) throw new TypeError("The second argument of import() must be an object");
  const attributes: unknown = Reflect.get(options, "with") ?? Reflect.get(options, "assert");
  if (attributes === undefined) return [];
  if (typeof attributes !== "object" || attributes === null) throw new TypeError("The 'with' option of import() must be an object");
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
    Object.defineProperty(interop, key, key === "__esModule" ? { value: true, enumerable: true } : { get: () => Reflect.get(namespace, key), enumerable: true });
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
  readonly #namespaces = new Map<Filename, object>();
  readonly #metas = new Map<Filename, ImportMetaObject>();
  readonly #interop = new Map<Filename, object>();
  #main: Filename | undefined;

  constructor(options: RuntimeOptions) {
    this.#fs = options.fs;
    this.#resolver = options.resolver;
    this.#commonJs = options.commonJs;
    this.#origin = options.origin ?? globalThis.location.origin;
    this.substitutionEnv = this.#resolver.substitutions === null ? {} : substitutionEnvironment(this.#resolver.substitutions);
  }

  /** Makes the hooks reachable from transformed modules. Call once per worker, before the first import. */
  install(): this {
    Reflect.set(globalThis, "__vk_rt", this.hooks());
    return this;
  }

  /** The object transformed code calls as `__vk_rt`. */
  hooks(): RuntimeHooks {
    return {
      dynamicImport: (specifier: unknown, options: unknown, parent: string) => this.importModule(String(specifier), parent, options),
      meta: (parent: string) => this.meta(parent),
      register: (path: string, namespace: object) => {
        this.#namespaces.set(path, namespace);
      },
      commonJsNamespace: (path: string, names: readonly string[]) => {
        const exports = this.#commonJs.requireFile(path);
        return [exports, ...propertyValues(exports, names)];
      },
      builtinNamespace: (name: string, names: readonly string[]) => {
        const builtin = this.#commonJs.builtin(name);
        return [builtin, ...propertyValues(builtin, names)];
      },
      requireJson: (path: string) => this.#commonJs.requireFile(path),
      instantiateWasm: (url: string, imports: WebAssembly.Imports) => WebAssembly.instantiateStreaming(fetch(new URL(url, this.#origin)), imports)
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
      if ((failure.code === "ERR_MODULE_NOT_FOUND" || failure.code === "ERR_UNSUPPORTED_DIR_IMPORT") && failure.url !== undefined) return failure.url;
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

  async importModule(specifier: string, parent: Filename | undefined, options?: unknown): Promise<object> {
    const attributes = attributesOf(options);
    const outcome = this.resolve({ specifier, parent, mode: "import" });
    if (!outcome.ok) throw toError(outcome.failure);
    const target = importTarget(outcome.resolution, attributes, null);
    if (target.kind === "failure") throw toError(target.failure);
    try {
      return await import(/* @vite-ignore */ new URL(target.url, this.#origin).href);
    } catch (error) {
      throw translateLinkError(error);
    }
  }

  async runMain(filename: Filename): Promise<object> {
    this.#main = filename;
    try {
      return await import(/* @vite-ignore */ new URL(moduleUrl({ kind: "module", path: filename, search: "" }), this.#origin).href);
    } catch (error) {
      throw translateLinkError(error);
    }
  }

  requireModule(filename: Filename, parent: Filename | undefined): unknown {
    const namespace = this.#namespaces.get(filename);
    if (namespace === undefined) throw new RequireEsmNotLoadedError(filename, parent);
    if (Object.prototype.hasOwnProperty.call(namespace, "module.exports")) return Reflect.get(namespace, "module.exports");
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
    const owner = name === undefined ? "" : ` (package ${name}${scope?.version === undefined ? "" : `@${scope.version}`})`;
    const why =
      entry !== undefined
        ? `"${name}" should have been replaced by "${entry.replacement.package}" at resolution; something required its native file directly.`
        : name === undefined
          ? "No package owns it, so no substitute applies."
          : `"${name}" has no entry in the substitution table, so it runs here only if it falls back to a wasm build on its own.`;
    return Object.assign(new Error(`Cannot load native addon ${filename}${owner}: native addons cannot run in the browser kernel. ${why}`), { code: "ERR_DLOPEN_FAILED" });
  }

  /** Namespaces registered so far; for tests and measurements. */
  get registeredModules(): number {
    return this.#namespaces.size;
  }
}
