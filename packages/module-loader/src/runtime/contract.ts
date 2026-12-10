/**
 * The contract between this package's ES module runtime and the Node layer's CommonJS loader
 * inside one process worker. There is one module cache per worker, keyed by realpath: a
 * CommonJS or JSON file lives in the CommonJS loader's `Module._cache`, an ES module in the
 * browser's module map, and each side reaches the other's entries only through these calls,
 * so a file has one instance whether `require` or `import` reached it first.
 *
 *   import ──> CommonJS file:  ESM facade ──> CommonJsLoader.requireFile(filename)
 *   require ─> ES module:      CommonJsLoader ──> EsmLoader.requireModule(filename, parent)
 *   import() in CommonJS code: CommonJsLoader ──> EsmLoader.importModule(specifier, parent)
 *   require.resolve, import.meta.resolve, import(): one Resolver, one substitution table
 */
import type { ResolutionFailure } from "../resolver/errors.ts";
import type { ResolveOutcome, ResolveRequest } from "../resolver/resolver.ts";

/** An absolute, symlink-free path: the identity of a module in both loaders. */
export type Filename = string;

/** What the Node layer's CommonJS loader gives the ES module runtime. */
export type CommonJsLoader = {
  /**
   * `module.exports` of the CommonJS or JSON file at `filename`, loading it through
   * `Module._load` on first use and from `Module._cache` after, exactly as `require` of that
   * filename does. A `.node` file must throw `nativeAddonError(filename)`.
   */
  requireFile(filename: Filename): unknown;
  /** The object `require("node:" + name)` returns; `name` has no `node:` prefix. */
  builtin(name: string): unknown;
};

/** What the ES module runtime gives the Node layer. */
export type EsmLoader = {
  /**
   * The shared resolver, synchronous over blocking syscalls. `Module._resolveFilename` must
   * call it with `mode: "require"` so CommonJS and ESM agree, including on substitutions.
   */
  resolve(request: ResolveRequest): ResolveOutcome;
  /** Throws the error Node throws for a failed resolution (`toError`). */
  throwFailure(failure: ResolutionFailure): never;
  /**
   * `require()` of an ES module, as Node 24: the namespace, or its `"module.exports"` export
   * when it has one. Only a module this worker has already evaluated is available; any other
   * throws `ERR_VK_REQUIRE_ESM_NOT_LOADED` (see RequireEsmNotLoadedError).
   */
  requireModule(filename: Filename, parent: Filename | undefined): unknown;
  /** The evaluated namespace `requireModule` derives its result from (Node's `importSyncForRequire`); throws as it does. */
  requireNamespace(filename: Filename, parent: Filename | undefined): object;
  /** `import()` from CommonJS code (Node's `importModuleDynamically` for a CommonJS module). */
  importModule(specifier: string, parent: Filename | undefined, options?: unknown): Promise<object>;
  /** Runs an ES module entry point, as `node file.mjs` does; `import.meta.main` is true in it. */
  runMain(filename: Filename): Promise<object>;
  /** Variables the substitution table asks every process to start with. */
  readonly substitutionEnv: Readonly<Record<string, string>>;
  /** The error `require()` of a native addon throws: shaped like Node's dlopen failure, so napi-rs loaders fall through to wasm. */
  nativeAddonError(filename: Filename): Error;
};
