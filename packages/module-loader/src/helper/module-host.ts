/**
 * The kernel-side helper: answers the service worker's module requests. It reads files through
 * the async syscall client, resolves each import, rewrites the source, and caches the result
 * by file identity and resolver generation. A load is a pure function of the request and the
 * filesystem, so a restarted service worker can ask again and get the same bytes.
 */
import { NODE_BUILTINS } from "../builtins/generated.ts";
import { runAsync } from "../fs.ts";
import type { Effect } from "../fs.ts";
import type { AsyncFileStore } from "../kernel-fs.ts";
import { dirname, pathToFileUrl } from "../paths.ts";
import { extname, importFormat, requireFormat, startsWithWasmMagic } from "../resolver/format.ts";
import type { FormatDecision } from "../resolver/format.ts";
import type { ResolutionFailure } from "../resolver/errors.ts";
import { Resolver } from "../resolver/resolver.ts";
import type { FsChange, ResolveOutcome } from "../resolver/resolver.ts";
import { renderEsm, scanEsm } from "../transform/esm.ts";
import type { EsmScan, StaticSite, StaticTarget } from "../transform/esm.ts";
import { rewriteDataModule } from "../transform/source-rewrite.ts";
import type { SourceRewrite } from "../transform/source-rewrite.ts";
import {
  builtinFacade,
  commonJsFacade,
  jsonFacade,
  prelinkModule,
  unresolvedModule,
  wasmFacade
} from "../transform/facades.ts";
import { initLexers, parseCjs, parseEsm } from "../transform/lexers.ts";
import { readWasmInterface } from "../transform/wasm.ts";
import { importTarget } from "../import-target.ts";
import { moduleUrl, parseModuleUrl } from "../urls.ts";
import type { ModuleUrl } from "../urls.ts";

export type ModuleResponse = {
  readonly status: number;
  readonly contentType: string;
  readonly body: Uint8Array<ArrayBuffer>;
};

export type ModuleRequest = { readonly pathname: string; readonly search: string };

/** Where a load's time went, summed over loads; for measurement only. */
export type HostTimings = {
  loads: number;
  /** Wall time inside `load`, summed; loads overlap, so this can exceed elapsed time. */
  loadMs: number;
  cacheHits: number;
  readMs: number;
  resolveMs: number;
  transformMs: number;
  readBytes: number;
  servedBytes: number;
};

/** What one file's literal `require` calls reach: ES modules, and CommonJS files to scan in turn. */
type RequireScan = {
  readonly identity: string;
  readonly generation: number;
  readonly modules: readonly string[];
  readonly commonJs: readonly string[];
};

/**
 * A `require("literal")` call, also through an alias a bundler or `createRequire` made
 * (`__require`, `require$1`, `module.require`). Over-matches (comments, strings, a shadowed
 * name) cost only a resolution; a computed specifier is out of reach, and its require(esm) fails
 * as documented.
 */
const REQUIRE_LITERAL = /require[\w$]*\s*\(\s*(["'])((?:(?!\1)[^\\\n])+)\1\s*\)/g;

type CacheEntry = {
  readonly generation: number;
  /** Every file the output was derived from, with the identity it had. */
  readonly inputs: ReadonlyMap<string, string>;
  readonly response: ModuleResponse;
};

const JS = "text/javascript; charset=utf-8";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function javascript(code: string): ModuleResponse {
  return { status: 200, contentType: JS, body: encoder.encode(code) };
}

function failure(
  code: ResolutionFailure["code"],
  message: string,
  errorClass: ResolutionFailure["errorClass"] = "Error"
): ResolutionFailure {
  return { code, message, errorClass };
}

/** The bytes as a whole, unshared buffer that can be transferred; copies only when they are not one. */
function owned(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const { buffer } = bytes;
  if (buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === buffer.byteLength)
    return new Uint8Array(buffer);
  return new Uint8Array(bytes);
}

function link(target: ModuleUrl): StaticTarget {
  return { url: moduleUrl(target), blankAttributes: false };
}

const RAW_TYPES: Readonly<Record<string, string>> = {
  ".wasm": "application/wasm",
  ".json": "application/json",
  ".js": JS,
  ".mjs": JS,
  ".cjs": JS
};

export type ModuleHostOptions = {
  readonly files: AsyncFileStore;
  readonly resolver: Resolver;
  /** Applied to each ES module's source (and `data:` module a static import names) before it is served. */
  readonly rewriteSource?: SourceRewrite;
};

export class ModuleHost {
  readonly timings: HostTimings = {
    loads: 0,
    loadMs: 0,
    cacheHits: 0,
    readMs: 0,
    resolveMs: 0,
    transformMs: 0,
    readBytes: 0,
    servedBytes: 0
  };
  /** Responses by what they served: a module format, "builtin", "raw", or "error" for a module that fails to link. */
  readonly served = new Map<string, number>();
  readonly #files: AsyncFileStore;
  readonly #resolver: Resolver;
  /** A resolver per set of user conditions a process asked for, beside the default one. */
  readonly #conditioned = new Map<string, Resolver>();
  readonly #rewriteSource: SourceRewrite | undefined;
  readonly #cache = new Map<string, CacheEntry>();
  readonly #requireScans = new Map<string, RequireScan>();
  readonly #ready = initLexers();

  constructor(options: ModuleHostOptions) {
    this.#files = options.files;
    this.#resolver = options.resolver;
    this.#rewriteSource = options.rewriteSource;
  }

  /** Forwards a filesystem change to the resolver; cached outputs revalidate by identity on their own. */
  invalidate(change: FsChange): void {
    this.#resolver.invalidate(change);
    for (const resolver of this.#conditioned.values()) resolver.invalidate(change);
  }

  /** The resolver for `conditions`; each one hears every change, so all share the default's generation. */
  #resolverFor(conditions: readonly string[]): Resolver {
    if (conditions.length === 0) return this.#resolver;
    const key = conditions.join(",");
    let resolver = this.#conditioned.get(key);
    if (resolver === undefined) {
      resolver = new Resolver({ userConditions: conditions, substitutions: this.#resolver.substitutions });
      this.#conditioned.set(key, resolver);
    }
    return resolver;
  }

  get cacheBytes(): number {
    let total = 0;
    for (const entry of this.#cache.values()) total += entry.response.body.byteLength;
    return total;
  }

  get cacheEntries(): number {
    return this.#cache.size;
  }

  /** Answers one module request. Never throws for a guest-visible problem: those become modules that fail as Node fails. */
  async load(request: ModuleRequest): Promise<ModuleResponse> {
    await this.#ready;
    const started = performance.now();
    this.timings.loads += 1;
    const target = parseModuleUrl(request.pathname, request.search);
    let response: ModuleResponse;
    switch (target?.kind) {
      case undefined:
        response = {
          status: 404,
          contentType: "text/plain; charset=utf-8",
          body: encoder.encode(`not a module URL: ${request.pathname}`)
        };
        break;
      case "builtin":
        response = this.#builtin(target.name);
        break;
      case "unresolved":
        response = javascript(unresolvedModule(target.failure));
        break;
      case "prelink":
        response = javascript(prelinkModule(target.urls));
        break;
      case "linked":
        response = javascript("__vk_rt.linked();\n");
        break;
      case "raw":
        response = await this.#raw(target.path);
        break;
      case "module":
        response = await this.#module(target.path, target.search, target.conditions ?? []);
        break;
    }
    this.timings.servedBytes += response.body.byteLength;
    this.timings.loadMs += performance.now() - started;
    if (target?.kind !== "module")
      this.#count(target === null ? "error" : target.kind === "unresolved" ? "error" : target.kind);
    return response;
  }

  #count(kind: string): void {
    this.served.set(kind, (this.served.get(kind) ?? 0) + 1);
  }

  #builtin(name: string): ModuleResponse {
    const names = NODE_BUILTINS.exports[name];
    if (names === undefined)
      return javascript(
        unresolvedModule(failure("ERR_UNKNOWN_BUILTIN_MODULE", `No such built-in module: node:${name}`))
      );
    return javascript(builtinFacade(name, names));
  }

  async #raw(path: string): Promise<ModuleResponse> {
    const started = performance.now();
    const file = await this.#files.read(path);
    this.timings.readMs += performance.now() - started;
    if (file === null)
      return { status: 404, contentType: "text/plain; charset=utf-8", body: encoder.encode(`ENOENT ${path}`) };
    this.timings.readBytes += file.bytes.byteLength;
    return {
      status: 200,
      contentType: RAW_TYPES[extname(path)] ?? "application/octet-stream",
      body: owned(file.bytes)
    };
  }

  async #fresh(entry: CacheEntry): Promise<boolean> {
    if (entry.generation !== this.#resolver.generation) return false;
    for (const [path, identity] of entry.inputs) if ((await this.#files.identity(path)) !== identity) return false;
    return true;
  }

  async #module(path: string, search: string, conditions: readonly string[]): Promise<ModuleResponse> {
    const key = `${path}\0${search}\0${conditions.join(",")}`;
    const cached = this.#cache.get(key);
    if (cached !== undefined && (await this.#fresh(cached))) {
      this.timings.cacheHits += 1;
      this.#count("cached");
      // The caller transfers the body, so the cached bytes stay put.
      return { ...cached.response, body: cached.response.body.slice() };
    }
    const generation = this.#resolver.generation;
    const inputs = new Map<string, string>();
    const response = await this.#build(path, search, conditions, inputs);
    if (inputs.size > 0)
      this.#cache.set(key, { generation, inputs, response: { ...response, body: response.body.slice() } });
    return response;
  }

  async #read(path: string, inputs: Map<string, string>): Promise<Uint8Array | null> {
    const started = performance.now();
    const file = await this.#files.read(path);
    this.timings.readMs += performance.now() - started;
    if (file === null) return null;
    inputs.set(path, file.identity);
    this.timings.readBytes += file.bytes.byteLength;
    return file.bytes;
  }

  async #resolve(
    specifier: string,
    parent: string,
    mode: "import" | "require",
    conditions: readonly string[] = []
  ): Promise<ResolveOutcome> {
    const started = performance.now();
    try {
      return await this.#resolverFor(conditions).resolveAsync({ specifier, parent, mode }, this.#files);
    } finally {
      this.timings.resolveMs += performance.now() - started;
    }
  }

  async #build(
    path: string,
    search: string,
    conditions: readonly string[],
    inputs: Map<string, string>
  ): Promise<ModuleResponse> {
    const bytes = await this.#read(path, inputs);
    if (bytes === null) {
      return javascript(unresolvedModule(failure("ERR_MODULE_NOT_FOUND", `Cannot find module '${path}'`)));
    }
    const decision = await runAsync(
      importFormat(path, () => this.#packageType(path)),
      this.#files
    );
    const started = performance.now();
    const format = this.#decide(decision, bytes, path);
    this.#count(typeof format === "string" ? format : "error");
    if (typeof format !== "string") return javascript(unresolvedModule(format));
    let response: ModuleResponse;
    switch (format) {
      case "json":
        response = javascript(jsonFacade(path));
        break;
      case "commonjs":
        {
          const source = decoder.decode(bytes);
          response = javascript(
            commonJsFacade(
              path,
              [...(await this.#commonJsNames(path, source, inputs, new Set()))],
              await this.#prelink(path, source, conditions)
            )
          );
        }
        break;
      case "wasm":
        response = await this.#wasm(path, bytes, conditions);
        break;
      case "module":
        response = await this.#esm(path, search, conditions, decoder.decode(bytes));
        break;
    }
    this.timings.transformMs += performance.now() - started;
    return response;
  }

  *#packageType(path: string): Effect<"module" | "commonjs" | "none"> {
    const scope = yield* this.#resolver.packageScope(path);
    return scope?.type ?? "none";
  }

  #decide(
    decision: FormatDecision,
    bytes: Uint8Array,
    path: string
  ): "module" | "commonjs" | "json" | "wasm" | ResolutionFailure {
    switch (decision.kind) {
      case "format":
        return decision.format === "addon"
          ? failure("ERR_UNKNOWN_FILE_EXTENSION", `Unknown file extension ".node" for ${path}`, "TypeError")
          : decision.format;
      case "wasm-or-module":
        return startsWithWasmMagic(bytes) ? "wasm" : "module";
      case "detect": {
        if (startsWithWasmMagic(bytes) && extname(path) === "") return "wasm";
        const parsed = parseEsm(decoder.decode(bytes), path);
        return "error" in parsed || !parsed.hasModuleSyntax ? "commonjs" : "module";
      }
      case "unknown-extension":
        return failure(
          "ERR_UNKNOWN_FILE_EXTENSION",
          `Unknown file extension "${decision.extension}" for ${path}`,
          "TypeError"
        );
    }
  }

  async #esm(path: string, search: string, conditions: readonly string[], original: string): Promise<ModuleResponse> {
    // Rewritten first, so the lexer's offsets below are the rewritten source's.
    const source = (await this.#rewriteSource?.(original, path)) ?? original;
    const parsed = parseEsm(source, path);
    // A source the lexer rejects goes to the engine unchanged, so the SyntaxError is the engine's own.
    if ("error" in parsed) return javascript(`${source}\n//# sourceURL=${pathToFileUrl(path).href}`);
    const scan: EsmScan = scanEsm(parsed.imports);
    // One at a time: the syscall client runs calls in order anyway, and this keeps phase timings exclusive.
    const targets: StaticTarget[] = [];
    for (const site of scan.statics) targets.push(await this.#staticTarget(site, path, conditions));
    return javascript(
      renderEsm(source, scan, targets, {
        path,
        url: moduleUrl({ kind: "module", path, search, conditions }),
        prelink: await this.#prelink(path, source, conditions, true)
      })
    );
  }

  async #staticTarget(site: StaticSite, parent: string, conditions: readonly string[]): Promise<StaticTarget> {
    const outcome = await this.#resolve(site.specifier, parent, "import", conditions);
    if (!outcome.ok) return link({ kind: "unresolved", failure: outcome.failure });
    const target = importTarget(outcome.resolution, site.attributes ?? [], site.phase, conditions);
    return target.kind === "url"
      ? { url: await rewriteDataModule(target.url, this.#rewriteSource), blankAttributes: target.blankAttributes }
      : link({ kind: "unresolved", failure: target.failure });
  }

  /**
   * Node 24 loads an ES module synchronously on `require`; the browser cannot. So a module that
   * reaches `require` of an ES module through literal specifiers, directly or through the CommonJS
   * files it requires, imports a prelink module first, which evaluates those ES modules before
   * this one runs and registers them for `require`. Side effects run earlier than in Node, and a
   * require that never runs still loads its module.
   *
   * An ES module's literal `require` of a module in its own package is left out. The scan also
   * reads comments, and packages document themselves with `require('<own name>')` (parse5, and
   * the copy of it Vite bundles): its entry statically imports the module being linked, so the
   * prelink's `import()` of the entry waits on its own importer and the graph never evaluates.
   * An ES module of a package that requires its own ES modules instead of importing them is rare.
   */
  async #prelink(path: string, source: string, conditions: readonly string[], esm = false): Promise<string | null> {
    const modules = new Set<string>();
    const pending = [path];
    const seen = new Set(pending);
    const ownPackage = esm ? await this.#packageDirectory(path) : null;
    for (let at = 0; at < pending.length; at += 1) {
      const file = pending[at] ?? "";
      const scan = await this.#requireScan(file, at === 0 ? source : null, conditions);
      if (scan === null) continue;
      for (const module of scan.modules) {
        if (module === path || (at === 0 && ownPackage !== null && module.startsWith(ownPackage))) continue;
        modules.add(module);
      }
      for (const next of scan.commonJs) if (!seen.has(next)) (seen.add(next), pending.push(next));
    }
    if (modules.size === 0) return null;
    return moduleUrl({
      kind: "prelink",
      urls: [...modules].sort().map((module) => moduleUrl({ kind: "module", path: module, search: "", conditions }))
    });
  }

  /** The directory of the package.json that scopes `path`, with a trailing slash, or null outside any. */
  async #packageDirectory(path: string): Promise<string | null> {
    const scope = await runAsync(this.#resolver.packageScope(path), this.#files);
    return scope === null ? null : `${dirname(scope.pjsonPath)}/`;
  }

  async #requireScan(path: string, known: string | null, conditions: readonly string[]): Promise<RequireScan | null> {
    const key = `${path}\0${conditions.join(",")}`;
    const cached = this.#requireScans.get(key);
    if (
      cached !== undefined &&
      cached.generation === this.#resolver.generation &&
      (await this.#files.identity(path)) === cached.identity
    )
      return cached;
    const file = await this.#files.read(path);
    if (file === null) return null;
    const source = known ?? decoder.decode(file.bytes);
    const modules: string[] = [];
    const commonJs: string[] = [];
    if (source.includes("require")) {
      for (const match of source.matchAll(REQUIRE_LITERAL)) {
        const outcome = await this.#resolve(match[2] ?? "", path, "require", conditions);
        if (!outcome.ok || outcome.resolution.kind !== "file") continue;
        const target = outcome.resolution.path;
        const kind = await this.#requiredFormat(target);
        if (kind === "module") modules.push(target);
        else if (kind === "commonjs") commonJs.push(target);
      }
    }
    const scan: RequireScan = { identity: file.identity, generation: this.#resolver.generation, modules, commonJs };
    this.#requireScans.set(key, scan);
    return scan;
  }

  async #requiredFormat(path: string): Promise<"module" | "commonjs" | null> {
    const decision = await runAsync(
      requireFormat(path, () => this.#packageType(path)),
      this.#files
    );
    if (decision.kind === "format")
      return decision.format === "module" || decision.format === "commonjs" ? decision.format : null;
    if (decision.kind !== "detect") return null;
    const file = await this.#files.read(path);
    if (file === null) return null;
    const parsed = parseEsm(decoder.decode(file.bytes), path);
    return "error" in parsed || !parsed.hasModuleSyntax ? "commonjs" : "module";
  }

  /** Node's `cjsPreparseModuleExports`: the lexer's names plus, transitively, those of re-exported CommonJS files. */
  async #commonJsNames(
    path: string,
    source: string,
    inputs: Map<string, string>,
    seen: Set<string>
  ): Promise<Set<string>> {
    seen.add(path);
    const { exports, reexports } = parseCjs(source, path);
    const names = new Set(exports);
    for (const reexport of reexports) {
      const outcome = await this.#resolve(reexport, path, "require");
      if (!outcome.ok || outcome.resolution.kind !== "file") continue;
      const target = outcome.resolution.path;
      const extension = extname(target);
      // Node follows every re-export whose registered extension is ".js", which is any but .json and .node.
      if (extension === ".json" || extension === ".node" || seen.has(target)) continue;
      const bytes = await this.#read(target, inputs);
      if (bytes === null) continue;
      for (const name of await this.#commonJsNames(target, decoder.decode(bytes), inputs, seen)) names.add(name);
    }
    return names;
  }

  async #wasm(path: string, bytes: Uint8Array, conditions: readonly string[]): Promise<ModuleResponse> {
    const shape = readWasmInterface(bytes);
    const imports: { module: string; url: string }[] = [];
    for (const module of shape.importModules) {
      const target = await this.#staticTarget(
        { specifier: module, start: 0, end: 0, statementEnd: 0, attributes: null, phase: null },
        path,
        conditions
      );
      imports.push({ module, url: target.url });
    }
    return javascript(wasmFacade(moduleUrl({ kind: "raw", path }), imports, shape.exports));
  }
}
