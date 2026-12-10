/**
 * A stand-in for the Node layer's CommonJS loader, implementing the contract against this
 * package's runtime: one `Module._cache` by realpath, `require` through the shared resolver,
 * `require(esm)` through the runtime, `.node` files through `nativeAddonError`. Built-ins are
 * stubs that record which members guest code touched, plus the few real functions the
 * fixtures use (`createRequire`, `fileURLToPath`, `pathToFileURL`, `path.join`).
 */
import { NODE_BUILTINS } from "../../src/builtins/generated.ts";
import { runSync } from "../../src/fs.ts";
import type { SyncFs } from "../../src/fs.ts";
import { basename, dirname, fileUrlToPath, normalize, pathToFileUrl, resolve } from "../../src/paths.ts";
import { toError } from "../../src/resolver/errors.ts";
import { requireFormat } from "../../src/resolver/format.ts";
import type { Resolver } from "../../src/resolver/resolver.ts";
import type { CommonJsLoader, EsmLoader, Filename } from "../../src/runtime/contract.ts";
import { parse as parseCjs } from "../../vendor/cjs-module-lexer/lexer.mjs";
import { parse as parseEsm } from "../../vendor/es-module-lexer/lexer.js";

type CommonJsModule = { id: string; filename: string; loaded: boolean; exports: unknown; require: Require | undefined };
type Require = ((specifier: string) => unknown) & { resolve(specifier: string): string; cache: Record<string, CommonJsModule | undefined> };

export type FakeOptions = {
  readonly fs: SyncFs & { read(path: string): { readonly bytes: Uint8Array } | null };
  readonly resolver: Resolver;
  /** Answer `.node` files and wasi bindings with a recording stub instead of failing (the experiment's "stub addons" run). */
  readonly stubAddons: boolean;
};

const decoder = new TextDecoder();

export class FakeCommonJs implements CommonJsLoader {
  readonly touched = new Map<string, number>();
  readonly cache = new Map<Filename, CommonJsModule>();
  requires = 0;
  silent = 0;
  esm: EsmLoader | undefined;
  readonly #options: FakeOptions;
  readonly #builtins = new Map<string, unknown>();

  constructor(options: FakeOptions) {
    this.#options = options;
  }

  #loader(): EsmLoader {
    if (this.esm === undefined) throw new Error("FakeCommonJs needs its EsmLoader before it runs code");
    return this.esm;
  }

  touch(key: string): void {
    if (this.silent === 0) this.touched.set(key, (this.touched.get(key) ?? 0) + 1);
  }

  makeRequire(parent: Filename | undefined): Require {
    const resolveFile = (specifier: string): { readonly builtin: string } | { readonly path: string } => {
      const outcome = this.#loader().resolve({ specifier, parent, mode: "require" });
      if (!outcome.ok) throw toError(outcome.failure);
      const { resolution } = outcome;
      if (resolution.kind === "builtin") return { builtin: resolution.name };
      if (resolution.kind === "url") throw new Error(`require() of a URL: ${resolution.url}`);
      return { path: resolution.path };
    };
    const cache = this.cache;
    const require = Object.assign(
      (specifier: string): unknown => {
        const target = resolveFile(specifier);
        return "builtin" in target ? this.builtin(target.builtin) : this.#load(target.path, parent);
      },
      {
        resolve: (specifier: string) => {
          const target = resolveFile(specifier);
          return "builtin" in target ? specifier : target.path;
        },
        cache: new Proxy<Record<string, CommonJsModule | undefined>>({}, {
          get: (_target, key) => (typeof key === "string" ? cache.get(key) : undefined),
          deleteProperty: (_target, key) => (typeof key === "string" ? cache.delete(key) : false)
        })
      }
    );
    return require;
  }

  requireFile(filename: Filename): unknown {
    return this.#load(filename, undefined);
  }

  #format(filename: Filename): "commonjs" | "module" | "json" | "addon" | "wasm" {
    const resolver = this.#options.resolver;
    const packageType = function* () {
      const scope = yield* resolver.packageScope(filename);
      return scope?.type ?? "none";
    };
    const decision = runSync(requireFormat(filename, packageType), this.#options.fs);
    if (decision.kind === "format") return decision.format;
    const file = this.#options.fs.read(filename);
    try {
      return parseEsm(file === null ? "" : decoder.decode(file.bytes))[3] ? "module" : "commonjs";
    } catch {
      return "commonjs";
    }
  }

  #load(filename: Filename, parent: Filename | undefined): unknown {
    const cached = this.cache.get(filename);
    if (cached !== undefined) return cached.exports;
    const format = this.#format(filename);
    if (format === "module") return this.#loader().requireModule(filename, parent);
    if (format === "addon") {
      if (this.#options.stubAddons) return this.stub(`addon:${basename(filename)}`);
      throw this.#loader().nativeAddonError(filename);
    }
    this.requires += 1;
    const file = this.#options.fs.read(filename);
    if (file === null) throw Object.assign(new Error(`Cannot find module '${filename}'`), { code: "MODULE_NOT_FOUND" });
    const module: CommonJsModule = { id: filename, filename, loaded: false, exports: {}, require: undefined };
    this.cache.set(filename, module);
    const source = decoder.decode(file.bytes);
    try {
      if (format === "json") {
        module.exports = JSON.parse(source);
      } else {
        if (this.#options.stubAddons && filename.endsWith(".wasi.cjs")) {
          // The binding's export names, as the experiment's stub had them: bundled loaders copy own keys.
          module.exports = this.stub(`addon:${basename(filename)}`, 0, parseCjs(source).exports.filter((name) => !name.startsWith("__napi")));
        } else {
          module.require = this.makeRequire(filename);
          // The wrapper shares line 1, so line numbers match the file; frames name the path, as Node's CommonJS frames do.
          const compiled: unknown = (0, eval)(`(function (exports, require, module, __filename, __dirname) {${source}\n})\n//# sourceURL=${filename}`);
          if (typeof compiled !== "function") throw new TypeError("CommonJS wrapper did not compile to a function");
          compiled.call(module.exports, module.exports, module.require, module, filename, dirname(filename));
        }
      }
    } catch (error) {
      this.cache.delete(filename);
      throw error;
    }
    module.loaded = true;
    return module.exports;
  }

  builtin(name: string): unknown {
    const cached = this.#builtins.get(name);
    if (cached !== undefined) return cached;
    const value = this.#makeBuiltin(name);
    this.#builtins.set(name, value);
    return value;
  }

  #makeBuiltin(name: string): unknown {
    const keys = NODE_BUILTINS.exports[name] ?? [];
    const fileURLToPath = (url: unknown) => fileUrlToPath(String(url));
    const pathToFileURL = (path: unknown) => pathToFileUrl(String(path));
    switch (name) {
      case "module":
        return this.withStub(name, keys, {
          createRequire: (from: unknown) => this.makeRequire(String(from).startsWith("file:") ? fileUrlToPath(String(from)) : String(from)),
          builtinModules: NODE_BUILTINS.withoutScheme,
          isBuiltin: (specifier: unknown) => NODE_BUILTINS.withoutScheme.includes(String(specifier).replace(/^node:/, ""))
        });
      case "url":
        return this.withStub(name, keys, { fileURLToPath, pathToFileURL, URL, URLSearchParams });
      case "path":
      case "path/posix": {
        const path = {
          sep: "/",
          delimiter: ":",
          join: (...parts: unknown[]) => normalize(parts.map(String).join("/")),
          resolve: (...parts: unknown[]) => resolve("/", ...parts.map(String)),
          dirname: (path: unknown) => dirname(String(path)),
          basename: (path: unknown, ext?: unknown) => {
            const base = basename(String(path));
            return typeof ext === "string" && base.endsWith(ext) ? base.slice(0, -ext.length) : base;
          },
          normalize: (path: unknown) => normalize(String(path)),
          isAbsolute: (path: unknown) => String(path).startsWith("/")
        };
        return this.withStub(name, keys, { ...path, posix: path });
      }
      case "process":
        return Reflect.get(globalThis, "process");
      default:
        return this.withStub(name, keys, {});
    }
  }

  /**
   * Real members over a recording stub that also lists every key Node 24 has, so the export
   * list matches. The target is a function because some builtins are classes (`events`).
   */
  withStub(name: string, keys: readonly string[], real: Record<string, unknown>): object {
    const stub = this.stub(`node:${name}`);
    const all = new Set([...keys, ...Object.keys(real)]);
    const target = Object.assign(function builtin() {}, real);
    return new Proxy(target, {
      get: (object, key) => (Object.prototype.hasOwnProperty.call(real, key) || key === "prototype" ? Reflect.get(object, key) : Reflect.get(stub, key)),
      has: (_object, key) => typeof key === "string" && all.has(key),
      ownKeys: (object) => [...all, ...Reflect.ownKeys(object).filter((key) => Reflect.getOwnPropertyDescriptor(object, key)?.configurable === false)],
      getOwnPropertyDescriptor: (object, key) => {
        const own = Reflect.getOwnPropertyDescriptor(object, key);
        if (own?.configurable === false) return own;
        if (typeof key !== "string" || !all.has(key)) return undefined;
        return { configurable: true, enumerable: true, writable: true, value: Object.prototype.hasOwnProperty.call(real, key) ? Reflect.get(object, key) : Reflect.get(stub, key) };
      }
    });
  }

  stub(path: string, depth = 0, keys: readonly string[] = []): object {
    const children = new Map<PropertyKey, object>();
    const assigned = new Map<PropertyKey, unknown>();
    const child = (key: PropertyKey, label: string) => {
      const existing = children.get(key);
      if (existing !== undefined) return existing;
      const made = this.stub(label, depth + 1);
      children.set(key, made);
      return made;
    };
    const proxy: object = new Proxy(function stubbed() {}, {
      get: (target, key) => {
        if (assigned.has(key)) return assigned.get(key);
        if (key === Symbol.toPrimitive) return () => `[stub ${path}]`;
        if (typeof key === "symbol") return key === Symbol.iterator ? function* empty() {} : undefined;
        if (key === "then") return undefined;
        if (key === "name" || key === "length") return Reflect.get(target, key);
        if (key === "prototype") return child(key, `${path}.prototype`);
        if (depth < 2) this.touch(`${path}.${key}`);
        return child(key, `${path}.${key}`);
      },
      set: (_target, key, value) => {
        assigned.set(key, value);
        return true;
      },
      apply: () => {
        if (depth < 3) this.touch(`${path}()`);
        return this.stub(`${path}()`, depth + 1);
      },
      construct: () => {
        if (depth < 3) this.touch(`new ${path}`);
        return this.stub(`new ${path}`, depth + 1);
      },
      ownKeys: (target) => [...new Set([...keys, ...Reflect.ownKeys(target)])],
      getOwnPropertyDescriptor: (target, key) =>
        Reflect.getOwnPropertyDescriptor(target, key) ?? (typeof key === "string" && keys.includes(key) ? { configurable: true, enumerable: true, value: Reflect.get(proxy, key) } : undefined)
    });
    return proxy;
  }
}
