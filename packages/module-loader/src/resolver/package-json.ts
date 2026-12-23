/**
 * package.json reading as Node v26.15.1's C++ reader (`src/node_modules.cc`) exposes it to
 * `lib/internal/modules/package_json_reader.js`: only `name`, `main`, `type`, `exports` and
 * `imports` matter, and `type` is "module", "commonjs" or "none".
 */
import { readText } from "../fs.ts";
import type { Effect } from "../fs.ts";
import { dirname, fileUrlToPath, pathToFileUrl } from "../paths.ts";
import { errors } from "./errors.ts";

export type PackageType = "module" | "commonjs" | "none";

export type PackageConfig = {
  readonly pjsonPath: string;
  readonly name: string | undefined;
  readonly main: string | undefined;
  readonly type: PackageType;
  readonly exports: unknown;
  readonly imports: unknown;
  /** Used only by the substitution table's version ranges. */
  readonly version: string | undefined;
};

/** A package scope lookup that found nothing still reports the last path it tried, as Node does. */
export type PackageScope =
  | { readonly exists: true; readonly config: PackageConfig }
  | { readonly exists: false; readonly pjsonPath: string };

export type PackageJsonCache = Map<string, PackageConfig | null>;

function field(object: object, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(object, key) ? Reflect.get(object, key) : undefined;
}

function stringField(object: object, key: string): string | undefined {
  const value = field(object, key);
  return typeof value === "string" ? value : undefined;
}

export function parsePackageJson(pjsonPath: string, text: string): PackageConfig | "invalid" {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "invalid";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      pjsonPath,
      name: undefined,
      main: undefined,
      type: "none",
      exports: undefined,
      imports: undefined,
      version: undefined
    };
  }
  const type = field(parsed, "type");
  return {
    pjsonPath,
    name: stringField(parsed, "name"),
    main: stringField(parsed, "main"),
    type: type === "module" || type === "commonjs" ? type : "none",
    exports: field(parsed, "exports"),
    imports: field(parsed, "imports"),
    version: stringField(parsed, "version")
  };
}

export type ReadContext = { readonly specifier?: string; readonly base?: string };

/**
 * `modulesBinding.readPackageJSON`: null when there is no file; a file that cannot be read or parsed
 * throws ERR_INVALID_PACKAGE_CONFIG. A read failure is not cached, as Node does not cache it.
 */
export function* readPackageJson(
  cache: PackageJsonCache,
  pjsonPath: string,
  context: ReadContext = {}
): Effect<PackageConfig | null> {
  const cached = cache.get(pjsonPath);
  if (cached !== undefined) return cached;
  const text = yield* readText(pjsonPath);
  if (text === null) {
    cache.set(pjsonPath, null);
    return null;
  }
  if (typeof text !== "string") throw errors.unreadablePackageConfig(pjsonPath, text);
  const config = parsePackageJson(pjsonPath, text);
  if (config === "invalid") {
    const importing =
      context.specifier !== undefined && context.base !== undefined
        ? ` while importing "${context.specifier}" from ${context.base}`
        : "";
    throw errors.invalidPackageConfig(`${pjsonPath}${importing}.`, undefined, undefined);
  }
  cache.set(pjsonPath, config);
  return config;
}

/** `GetPackageScopeConfig`: walks up from a module URL, stopping at a `node_modules` directory. */
export function* getPackageScopeConfig(cache: PackageJsonCache, resolved: URL): Effect<PackageScope> {
  let packageJsonUrl = new URL("./package.json", resolved);
  for (;;) {
    if (packageJsonUrl.pathname.endsWith("node_modules/package.json")) break;
    const config = yield* readPackageJson(cache, fileUrlToPath(packageJsonUrl));
    if (config !== null) return { exists: true, config };
    const lastPathname = packageJsonUrl.pathname;
    packageJsonUrl = new URL("../package.json", packageJsonUrl);
    if (packageJsonUrl.pathname === lastPathname) break;
  }
  return { exists: false, pjsonPath: fileUrlToPath(packageJsonUrl) };
}

/** `TraverseParent` for CommonJS: never reads `/package.json` and stops at a directory named `node_modules`. */
export function* getNearestParentPackageJson(cache: PackageJsonCache, checkPath: string): Effect<PackageConfig | null> {
  let current = checkPath;
  for (;;) {
    current = dirname(current);
    if (dirname(current) === current) return null;
    if (current.slice(current.lastIndexOf("/") + 1) === "node_modules") return null;
    const config = yield* readPackageJson(cache, `${current}/package.json`);
    if (config !== null) return config;
  }
}

export function* getPackageType(cache: PackageJsonCache, path: string): Effect<PackageType> {
  const scope = yield* getPackageScopeConfig(cache, pathToFileUrl(path));
  return scope.exists ? scope.config.type : "none";
}
