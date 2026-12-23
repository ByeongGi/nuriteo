/**
 * ES module resolution, ported from Node v26.15.1 `lib/internal/modules/esm/resolve.js`
 * (MIT, Copyright Node.js contributors; see ../../NOTICE.md). Function names and order follow
 * the original so a reader can diff the two. Deprecation warnings are not emitted.
 */
import type { Effect } from "../fs.ts";
import { fileUrlToPath, pathToFileUrl, resolve as resolvePath } from "../paths.ts";
import { errors, ResolutionError } from "./errors.ts";
import { getPackageScopeConfig, readPackageJson } from "./package-json.ts";
import type { PackageConfig } from "./package-json.ts";
import { realpath } from "./realpath.ts";
import type { ResolverState } from "./state.ts";

export type Conditions = ReadonlySet<string>;

function basePath(base: URL | undefined): string | undefined {
  if (base === undefined) return undefined;
  if (base.protocol !== "file:") return base.href;
  try {
    return fileUrlToPath(base);
  } catch {
    return base.href;
  }
}

function urlCanParse(input: string): boolean {
  return URL.canParse(input);
}

const LEGACY_MAIN_EXTENSIONS = ["", ".js", ".json", ".node", "/index.js", "/index.json", "/index.node"] as const;
const LEGACY_INDEX_EXTENSIONS = ["./index.js", "./index.json", "./index.node"] as const;

/** `legacyMainResolve` with the C++ `FSLegacyMainResolve` inlined. */
function* legacyMainResolve(
  state: ResolverState,
  packageJsonUrl: URL,
  packageConfig: PackageConfig,
  base: URL | undefined
): Effect<URL> {
  const pkgPath = fileUrlToPath(new URL(".", packageJsonUrl));
  if (packageConfig.main !== undefined) {
    const initial = resolvePath(pkgPath, packageConfig.main);
    for (const extension of LEGACY_MAIN_EXTENSIONS) {
      const candidate = initial + extension;
      if ((yield* state.stat(candidate)) === "file")
        return pathToFileUrl(resolvePath(pkgPath, packageConfig.main + extension));
    }
  }
  for (const extension of LEGACY_INDEX_EXTENSIONS) {
    const candidate = resolvePath(pkgPath, extension);
    if ((yield* state.stat(candidate)) === "file") return pathToFileUrl(candidate);
  }
  // FSLegacyMainResolve names the resolved "main", or index.js when there is none.
  const missing = resolvePath(pkgPath, packageConfig.main ?? "index.js");
  throw errors.moduleNotFound(missing, basePath(base) ?? "", null);
}

const ENCODED_SEP = /%2F|%5C/i;

function* finalizeResolution(state: ResolverState, resolved: URL, base: URL | undefined): Effect<URL> {
  if (ENCODED_SEP.test(resolved.pathname)) {
    throw errors.invalidModuleSpecifier(
      resolved.pathname,
      'must not include encoded "/" or "\\" characters',
      basePath(base)
    );
  }
  let path: string;
  try {
    path = fileUrlToPath(resolved);
  } catch (error) {
    if (
      error instanceof TypeError &&
      "code" in error &&
      (error.code === "ERR_INVALID_FILE_URL_PATH" || error.code === "ERR_INVALID_URL_SCHEME")
    ) {
      throw errors.fileUrl(error.code, error.message);
    }
    throw error;
  }
  // Node slices with -1 here, which keeps only the trailing "/": any path ending in "/" stats the root, a directory.
  const kind = yield* state.stat(path.endsWith("/") ? "/" : path);
  if (kind === "directory") throw errors.unsupportedDirImport(path, basePath(base) ?? "", resolved.href);
  if (kind !== "file") throw errors.moduleNotFound(path || resolved.pathname, basePath(base) ?? "", resolved.href);
  const real = (yield* realpath(state.realpaths, path)) ?? path;
  const out = pathToFileUrl(real + (path.endsWith("/") ? "/" : ""));
  out.search = resolved.search;
  out.hash = resolved.hash;
  return out;
}

function importNotDefined(specifier: string, packageJsonUrl: URL | undefined, base: URL): ResolutionError {
  return errors.importNotDefined(
    specifier,
    packageJsonUrl === undefined ? undefined : fileUrlToPath(new URL(".", packageJsonUrl)),
    basePath(base) ?? ""
  );
}

function exportsNotFound(subpath: string, packageJsonUrl: URL, base: URL | undefined): ResolutionError {
  return errors.packagePathNotExported(fileUrlToPath(new URL(".", packageJsonUrl)), subpath, basePath(base));
}

function throwInvalidSubpath(
  request: string,
  match: string,
  packageJsonUrl: URL,
  internal: boolean,
  base: URL | undefined
): never {
  const reason = `request is not a valid match in pattern "${match}" for the "${internal ? "imports" : "exports"}" resolution of ${fileUrlToPath(packageJsonUrl)}`;
  throw errors.invalidModuleSpecifier(request, reason, basePath(base));
}

function invalidPackageTarget(
  subpath: string,
  target: unknown,
  packageJsonUrl: URL,
  internal: boolean,
  base: URL | undefined
): ResolutionError {
  return errors.invalidPackageTarget(
    fileUrlToPath(new URL(".", packageJsonUrl)),
    subpath,
    target,
    internal,
    basePath(base)
  );
}

const INVALID_SEGMENT =
  /(^|\\|\/)((\.|%2e)(\.|%2e)?|(n|%6e|%4e)(o|%6f|%4f)(d|%64|%44)(e|%65|%45)(_|%5f)(m|%6d|%4d)(o|%6f|%4f)(d|%64|%44)(u|%75|%55)(l|%6c|%4c)(e|%65|%45)(s|%73|%53))?(\\|\/|$)/i;
const DEPRECATED_INVALID_SEGMENT =
  /(^|\\|\/)((\.|%2e)(\.|%2e)?|(n|%6e|%4e)(o|%6f|%4f)(d|%64|%44)(e|%65|%45)(_|%5f)(m|%6d|%4d)(o|%6f|%4f)(d|%64|%44)(u|%75|%55)(l|%6c|%4c)(e|%65|%45)(s|%73|%53))(\\|\/|$)/i;

function replacePattern(input: string, subpath: string): string {
  return input.replace(/\*/g, () => subpath);
}

type TargetArgs = {
  readonly subpath: string;
  readonly match: string;
  readonly packageJsonUrl: URL;
  readonly base: URL | undefined;
  readonly pattern: boolean;
  readonly internal: boolean;
  readonly isPathMap: boolean;
  readonly conditions: Conditions;
};

function* resolvePackageTargetString(state: ResolverState, target: string, args: TargetArgs): Effect<URL> {
  const { subpath, match, packageJsonUrl, base, pattern, internal, conditions } = args;
  if (subpath !== "" && !pattern && target[target.length - 1] !== "/") {
    throw invalidPackageTarget(match, target, packageJsonUrl, internal, base);
  }
  if (!target.startsWith("./")) {
    if (internal && target[0] !== "/" && !target.startsWith("../")) {
      if (!urlCanParse(target)) {
        const exportTarget = pattern ? replacePattern(target, subpath) : target + subpath;
        return yield* packageResolve(state, exportTarget, packageJsonUrl, conditions);
      }
    }
    throw invalidPackageTarget(match, target, packageJsonUrl, internal, base);
  }
  if (INVALID_SEGMENT.test(target.slice(2))) {
    if (DEPRECATED_INVALID_SEGMENT.test(target.slice(2)))
      throw invalidPackageTarget(match, target, packageJsonUrl, internal, base);
  }
  const resolved = new URL(target, packageJsonUrl);
  const packagePath = new URL(".", packageJsonUrl).pathname;
  if (!resolved.pathname.startsWith(packagePath))
    throw invalidPackageTarget(match, target, packageJsonUrl, internal, base);
  if (subpath === "") return resolved;
  if (INVALID_SEGMENT.test(subpath)) {
    const request = pattern ? match.replace("*", () => subpath) : match + subpath;
    if (DEPRECATED_INVALID_SEGMENT.test(subpath)) throwInvalidSubpath(request, match, packageJsonUrl, internal, base);
  }
  if (pattern) return new URL(replacePattern(resolved.href, subpath));
  return new URL(subpath, resolved);
}

function isArrayIndex(key: string): boolean {
  const keyNum = Number(key);
  if (`${keyNum}` !== key) return false;
  return keyNum >= 0 && keyNum < 0xffff_ffff;
}

function* resolvePackageTarget(
  state: ResolverState,
  target: unknown,
  args: TargetArgs
): Effect<URL | null | undefined> {
  if (typeof target === "string") return yield* resolvePackageTargetString(state, target, args);
  if (Array.isArray(target)) {
    if (target.length === 0) return null;
    let lastException: unknown;
    for (const item of target) {
      let result: URL | null | undefined;
      try {
        result = yield* resolvePackageTarget(state, item, args);
      } catch (error) {
        lastException = error;
        if (error instanceof ResolutionError && error.code === "ERR_INVALID_PACKAGE_TARGET") continue;
        throw error;
      }
      if (result === undefined) continue;
      if (result === null) {
        lastException = null;
        continue;
      }
      return result;
    }
    if (lastException === undefined || lastException === null) return lastException;
    throw lastException;
  }
  if (typeof target === "object" && target !== null) {
    const keys = Object.getOwnPropertyNames(target);
    for (const key of keys) {
      if (isArrayIndex(key)) {
        throw errors.invalidPackageConfig(
          fileUrlToPath(args.packageJsonUrl),
          args.base?.href,
          '"exports" cannot contain numeric property keys.'
        );
      }
    }
    for (const key of keys) {
      if (key === "default" || args.conditions.has(key)) {
        const result = yield* resolvePackageTarget(state, Reflect.get(target, key), args);
        if (result === undefined) continue;
        return result;
      }
    }
    return undefined;
  }
  if (target === null) return null;
  throw invalidPackageTarget(args.match, target, args.packageJsonUrl, args.internal, args.base);
}

function isConditionalExportsMainSugar(exports: unknown, packageJsonUrl: URL, base: URL | undefined): boolean {
  if (typeof exports === "string" || Array.isArray(exports)) return true;
  if (typeof exports !== "object" || exports === null) return false;
  const keys = Object.getOwnPropertyNames(exports);
  let isConditionalSugar = false;
  let index = 0;
  for (const key of keys) {
    const current = key === "" || key[0] !== ".";
    if (index++ === 0) {
      isConditionalSugar = current;
    } else if (isConditionalSugar !== current) {
      throw errors.invalidPackageConfig(
        fileUrlToPath(packageJsonUrl),
        base?.href,
        "\"exports\" cannot contain some keys starting with '.' and some not. The exports object must either be an object of package subpath keys or an object of main entry condition name keys only."
      );
    }
  }
  return isConditionalSugar;
}

function patternKeyCompare(a: string, b: string): number {
  const aPatternIndex = a.indexOf("*");
  const bPatternIndex = b.indexOf("*");
  const baseLenA = aPatternIndex === -1 ? a.length : aPatternIndex + 1;
  const baseLenB = bPatternIndex === -1 ? b.length : bPatternIndex + 1;
  if (baseLenA > baseLenB) return -1;
  if (baseLenB > baseLenA) return 1;
  if (aPatternIndex === -1) return 1;
  if (bPatternIndex === -1) return -1;
  if (a.length > b.length) return -1;
  if (b.length > a.length) return 1;
  return 0;
}

function bestPatternMatch(
  map: object,
  request: string
): { readonly key: string; readonly subpath: string } | undefined {
  let bestMatch = "";
  let bestMatchSubpath = "";
  for (const key of Object.getOwnPropertyNames(map)) {
    const patternIndex = key.indexOf("*");
    if (patternIndex !== -1 && request.startsWith(key.slice(0, patternIndex))) {
      const patternTrailer = key.slice(patternIndex + 1);
      if (
        request.length >= key.length &&
        request.endsWith(patternTrailer) &&
        patternKeyCompare(bestMatch, key) === 1 &&
        key.lastIndexOf("*") === patternIndex
      ) {
        bestMatch = key;
        bestMatchSubpath = request.slice(patternIndex, request.length - patternTrailer.length);
      }
    }
  }
  return bestMatch === "" ? undefined : { key: bestMatch, subpath: bestMatchSubpath };
}

export function* packageExportsResolve(
  state: ResolverState,
  packageJsonUrl: URL,
  packageSubpath: string,
  packageConfig: PackageConfig,
  base: URL | undefined,
  conditions: Conditions
): Effect<URL> {
  let exports = packageConfig.exports;
  if (isConditionalExportsMainSugar(exports, packageJsonUrl, base)) exports = { ".": exports };
  if (typeof exports !== "object" || exports === null) throw exportsNotFound(packageSubpath, packageJsonUrl, base);
  if (
    Object.prototype.hasOwnProperty.call(exports, packageSubpath) &&
    !packageSubpath.includes("*") &&
    !packageSubpath.endsWith("/")
  ) {
    const result = yield* resolvePackageTarget(state, Reflect.get(exports, packageSubpath), {
      subpath: "",
      match: packageSubpath,
      packageJsonUrl,
      base,
      pattern: false,
      internal: false,
      isPathMap: false,
      conditions
    });
    if (result === null || result === undefined) throw exportsNotFound(packageSubpath, packageJsonUrl, base);
    return result;
  }
  const best = bestPatternMatch(exports, packageSubpath);
  if (best !== undefined) {
    const result = yield* resolvePackageTarget(state, Reflect.get(exports, best.key), {
      subpath: best.subpath,
      match: best.key,
      packageJsonUrl,
      base,
      pattern: true,
      internal: false,
      isPathMap: packageSubpath.endsWith("/"),
      conditions
    });
    if (result === null || result === undefined) throw exportsNotFound(packageSubpath, packageJsonUrl, base);
    return result;
  }
  throw exportsNotFound(packageSubpath, packageJsonUrl, base);
}

export function* packageImportsResolve(
  state: ResolverState,
  name: string,
  base: URL,
  conditions: Conditions
): Effect<URL> {
  if (name === "#" || name.endsWith("/")) {
    throw errors.invalidModuleSpecifier(name, "is not a valid internal imports specifier name", basePath(base));
  }
  let packageJsonUrl: URL | undefined;
  const scope = yield* getPackageScopeConfig(state.packageJson, base);
  if (scope.exists) {
    packageJsonUrl = pathToFileUrl(scope.config.pjsonPath);
    const imports = scope.config.imports;
    if (typeof imports === "object" && imports !== null) {
      if (Object.prototype.hasOwnProperty.call(imports, name) && !name.includes("*")) {
        const result = yield* resolvePackageTarget(state, Reflect.get(imports, name), {
          subpath: "",
          match: name,
          packageJsonUrl,
          base,
          pattern: false,
          internal: true,
          isPathMap: false,
          conditions
        });
        if (result !== null && result !== undefined) return result;
      } else {
        const best = bestPatternMatch(imports, name);
        if (best !== undefined) {
          const result = yield* resolvePackageTarget(state, Reflect.get(imports, best.key), {
            subpath: best.subpath,
            match: best.key,
            packageJsonUrl,
            base,
            pattern: true,
            internal: true,
            isPathMap: false,
            conditions
          });
          if (result !== null && result !== undefined) return result;
        }
      }
    }
  }
  throw importNotDefined(name, packageJsonUrl, base);
}

const INVALID_PACKAGE_NAME = /^\.|%|\\/;

export function parsePackageName(
  specifier: string,
  base: URL | undefined
): { readonly packageName: string; readonly packageSubpath: string; readonly isScoped: boolean } {
  let separatorIndex = specifier.indexOf("/");
  let valid = true;
  let isScoped = false;
  if (specifier[0] === "@") {
    isScoped = true;
    if (separatorIndex === -1 || specifier.length === 0) valid = false;
    else separatorIndex = specifier.indexOf("/", separatorIndex + 1);
  }
  const packageName = separatorIndex === -1 ? specifier : specifier.slice(0, separatorIndex);
  if (INVALID_PACKAGE_NAME.test(packageName)) valid = false;
  if (!valid) throw errors.invalidModuleSpecifier(specifier, "is not a valid package name", basePath(base));
  const packageSubpath = `.${separatorIndex === -1 ? "" : specifier.slice(separatorIndex)}`;
  return { packageName, packageSubpath, isScoped };
}

/** `getPackageJSONURL`: self-reference first, then each `node_modules` directory up the tree. */
function* getPackageJsonUrl(
  state: ResolverState,
  specifier: string,
  base: URL
): Effect<{ readonly packageJsonUrl: URL; readonly packageJsonPath: string; readonly packageSubpath: string }> {
  const { packageName, packageSubpath, isScoped } = parsePackageName(specifier, base);
  const scope = yield* getPackageScopeConfig(state.packageJson, base);
  if (
    scope.exists &&
    scope.config.exports !== undefined &&
    scope.config.exports !== null &&
    scope.config.name === packageName
  ) {
    return {
      packageJsonUrl: pathToFileUrl(scope.config.pjsonPath),
      packageJsonPath: scope.config.pjsonPath,
      packageSubpath
    };
  }
  let packageJsonUrl = new URL(`./node_modules/${packageName}/package.json`, base);
  let packageJsonPath = fileUrlToPath(packageJsonUrl);
  let lastPath: string;
  do {
    const kind = yield* state.stat(packageJsonPath.slice(0, packageJsonPath.length - 13));
    if (kind !== "directory") {
      lastPath = packageJsonPath;
      packageJsonUrl = new URL(
        `${isScoped ? "../" : ""}../../../node_modules/${packageName}/package.json`,
        packageJsonUrl
      );
      packageJsonPath = fileUrlToPath(packageJsonUrl);
      continue;
    }
    return { packageJsonUrl, packageJsonPath, packageSubpath };
  } while (packageJsonPath.length !== lastPath.length);
  throw errors.moduleNotFound(packageName, basePath(base) ?? "", null);
}

export function* packageResolve(
  state: ResolverState,
  specifier: string,
  base: URL,
  conditions: Conditions
): Effect<URL> {
  if (state.builtins.withoutScheme.has(specifier)) return new URL(`node:${specifier}`);
  const substituted = yield* state.substitute(specifier, base);
  if (substituted !== undefined) return substituted;
  const { packageJsonUrl, packageJsonPath, packageSubpath } = yield* getPackageJsonUrl(state, specifier, base);
  const packageConfig = (yield* readPackageJson(state.packageJson, packageJsonPath, {
    specifier,
    base: basePath(base) ?? base.href
  })) ?? {
    pjsonPath: packageJsonPath,
    name: undefined,
    main: undefined,
    type: "none",
    exports: undefined,
    imports: undefined,
    version: undefined
  };
  if (packageConfig.exports !== undefined && packageConfig.exports !== null) {
    return yield* packageExportsResolve(state, packageJsonUrl, packageSubpath, packageConfig, base, conditions);
  }
  if (packageSubpath === ".") return yield* legacyMainResolve(state, packageJsonUrl, packageConfig, base);
  return new URL(packageSubpath, packageJsonUrl);
}

export function isRelativeSpecifier(specifier: string): boolean {
  if (specifier[0] === ".") {
    if (specifier.length === 1 || specifier[1] === "/") return true;
    if (specifier[1] === ".") {
      if (specifier.length === 2 || specifier[2] === "/") return true;
    }
  }
  return false;
}

export function shouldBeTreatedAsRelativeOrAbsolutePath(specifier: string): boolean {
  if (specifier === "") return false;
  if (specifier[0] === "/") return true;
  return isRelativeSpecifier(specifier);
}

export function* moduleResolve(
  state: ResolverState,
  specifier: string,
  base: URL,
  conditions: Conditions
): Effect<URL> {
  const isData = base.protocol === "data:";
  let resolved: URL;
  if (shouldBeTreatedAsRelativeOrAbsolutePath(specifier)) {
    try {
      resolved = new URL(specifier, base);
    } catch {
      throw errors.unsupportedResolveRequest(specifier, base.href);
    }
  } else if (base.protocol === "file:" && specifier[0] === "#") {
    resolved = yield* packageImportsResolve(state, specifier, base, conditions);
  } else {
    const url = URL.parse(specifier);
    if (url !== null) {
      resolved = url;
    } else {
      if (isData && !state.builtins.withoutScheme.has(specifier))
        throw errors.unsupportedResolveRequest(specifier, base.href);
      resolved = yield* packageResolve(state, specifier, base, conditions);
    }
  }
  if (resolved.protocol !== "file:") return resolved;
  return yield* finalizeResolution(state, resolved, base);
}
