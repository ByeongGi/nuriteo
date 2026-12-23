/**
 * CommonJS resolution (`require.resolve`), ported from Node v26.15.1
 * `lib/internal/modules/cjs/loader.js` (MIT, Copyright Node.js contributors; see
 * ../../NOTICE.md): `Module._resolveFilename`, `_resolveLookupPaths`, `_findPath`,
 * `_nodeModulePaths`, `trySelf`, `resolveExports`, `tryPackage`. `--preserve-symlinks`,
 * `options.paths` and the `Module._pathCache` are left out; the resolver caches results.
 */
import type { Effect } from "../fs.ts";
import { dirname, fileUrlToPath, isAbsolute, normalize, pathToFileUrl, resolve } from "../paths.ts";
import { errors, ResolutionError } from "./errors.ts";
import { packageExportsResolve, packageImportsResolve } from "./esm.ts";
import type { Conditions } from "./esm.ts";
import { getNearestParentPackageJson, readPackageJson } from "./package-json.ts";
import { realpath } from "./realpath.ts";
import type { ResolverState } from "./state.ts";

export const CJS_EXTENSIONS = [".js", ".json", ".node"] as const;

function* toRealPath(state: ResolverState, path: string): Effect<string> {
  return (yield* realpath(state.realpaths, path)) ?? path;
}

function* tryFile(state: ResolverState, requestPath: string): Effect<string | false> {
  if ((yield* state.stat(requestPath)) !== "file") return false;
  return yield* toRealPath(state, requestPath);
}

function* tryExtensions(state: ResolverState, basePath: string): Effect<string | false> {
  for (const extension of CJS_EXTENSIONS) {
    const filename = yield* tryFile(state, basePath + extension);
    if (filename !== false) return filename;
  }
  return false;
}

function* tryPackage(state: ResolverState, requestPath: string): Effect<string | false> {
  const config = yield* readPackageJson(state.packageJson, resolve(requestPath, "package.json"));
  const main = config?.main;
  if (main === undefined || main === "") return yield* tryExtensions(state, resolve(requestPath, "index"));
  const filename = resolve(requestPath, main);
  let actual =
    (yield* tryFile(state, filename)) ||
    (yield* tryExtensions(state, filename)) ||
    (yield* tryExtensions(state, resolve(filename, "index")));
  if (actual === false) {
    actual = yield* tryExtensions(state, resolve(requestPath, "index"));
    if (actual === false) throw errors.cjsInvalidMain(filename);
  }
  return actual;
}

function* finalizeEsmResolution(state: ResolverState, resolved: URL, parentPath: string | undefined): Effect<string> {
  if (/%2F|%5C/i.test(resolved.href)) {
    throw errors.invalidModuleSpecifier(resolved.href, 'must not include encoded "/" or "\\" characters', parentPath);
  }
  const filename = fileUrlToPath(resolved);
  const actual = yield* tryFile(state, filename);
  if (actual !== false) return actual;
  throw errors.cjsEsmNotFound(filename);
}

function* trySelf(
  state: ResolverState,
  parentPath: string | undefined,
  request: string,
  conditions: Conditions
): Effect<string | false> {
  if (parentPath === undefined) return false;
  const pkg = yield* getNearestParentPackageJson(state.packageJson, parentPath);
  if (pkg === null || pkg.exports === undefined || pkg.name === undefined) return false;
  let expansion: string;
  if (request === pkg.name) expansion = ".";
  else if (request.startsWith(`${pkg.name}/`)) expansion = `.${request.slice(pkg.name.length)}`;
  else return false;
  try {
    return yield* finalizeEsmResolution(
      state,
      yield* packageExportsResolve(
        state,
        pathToFileUrl(pkg.pjsonPath),
        expansion,
        pkg,
        pathToFileUrl(parentPath),
        conditions
      ),
      parentPath
    );
  } catch (error) {
    // Node 26 resolveExpansion: the message names the subpath ("./missing"), not the request.
    if (error instanceof ResolutionError && error.code === "ERR_MODULE_NOT_FOUND")
      throw errors.cjsEsmNotFound(expansion);
    throw error;
  }
}

const EXPORTS_PATTERN = /^((?:@[^/\\%]+\/)?[^./\\%][^/\\%]*)(\/.*)?$/;

function* resolveExports(
  state: ResolverState,
  nmPath: string,
  request: string,
  conditions: Conditions
): Effect<string | undefined> {
  const match = EXPORTS_PATTERN.exec(request);
  const name = match?.[1];
  if (name === undefined) return undefined;
  const expansion = match?.[2] ?? "";
  const pkgPath = resolve(nmPath, name);
  const pkg = yield* readPackageJson(state.packageJson, resolve(pkgPath, "package.json"));
  if (pkg !== null && pkg.exports !== undefined && pkg.exports !== null) {
    try {
      return yield* finalizeEsmResolution(
        state,
        yield* packageExportsResolve(
          state,
          pathToFileUrl(`${pkgPath}/package.json`),
          `.${expansion}`,
          pkg,
          undefined,
          conditions
        ),
        undefined
      );
    } catch (error) {
      if (error instanceof ResolutionError && error.code === "ERR_MODULE_NOT_FOUND")
        throw errors.cjsEsmNotFound(request);
      throw error;
    }
  }
  return undefined;
}

function hasTrailingSlash(request: string): boolean {
  if (request.length === 0) return false;
  const last = request[request.length - 1];
  if (last === "/") return true;
  if (last !== ".") return false;
  if (request.length === 1 || request[request.length - 2] === "/") return true;
  return request[request.length - 2] === "." && (request.length === 2 || request[request.length - 3] === "/");
}

function isRelative(request: string): boolean {
  return request === "." || request === ".." || request.startsWith("./") || request.startsWith("../");
}

function* findPath(
  state: ResolverState,
  request: string,
  lookup: readonly string[],
  conditions: Conditions
): Effect<string | false> {
  const absoluteRequest = isAbsolute(request);
  const paths = absoluteRequest ? [""] : lookup;
  if (paths.length === 0) return false;
  const trailingSlash = hasTrailingSlash(request);
  const insidePath = !(isRelative(request) && normalize(request).startsWith(".."));
  for (const curPath of paths) {
    if (insidePath && curPath !== "" && (yield* state.stat(curPath)) !== "directory") continue;
    if (!absoluteRequest) {
      const exported = yield* resolveExports(state, curPath, request, conditions);
      if (exported !== undefined) return exported;
    }
    const basePath = resolve(curPath, request);
    let filename: string | false = false;
    const kind = yield* state.stat(basePath);
    if (!trailingSlash) {
      if (kind === "file") filename = yield* toRealPath(state, basePath);
      if (filename === false) filename = yield* tryExtensions(state, basePath);
    }
    if (filename === false && kind === "directory") filename = yield* tryPackage(state, basePath);
    if (filename !== false) return filename;
  }
  return false;
}

/** `Module._nodeModulePaths` for POSIX: every ancestor's `node_modules`, skipping directories that are themselves `node_modules`. */
export function nodeModulePaths(from: string): string[] {
  const resolved = resolve(from);
  if (resolved === "/") return ["/node_modules"];
  const paths: string[] = [];
  const segments = resolved.split("/").filter((segment) => segment !== "");
  for (let end = segments.length; end > 0; end -= 1) {
    if (segments[end - 1] === "node_modules") continue;
    paths.push(`/${segments.slice(0, end).join("/")}/node_modules`);
  }
  paths.push("/node_modules");
  return paths;
}

export type CjsParent = {
  /** The requiring module's filename; undefined for a request with no parent module (the entry, `-e`). */
  readonly filename: string | undefined;
  /** `module.paths` when it is not derived from `filename`, as for the temporary module Node builds for import hints. */
  readonly paths?: readonly string[];
  /** Directory relative requests resolve against when there is no parent filename. */
  readonly cwd: string;
};

export type CjsResult =
  | { readonly kind: "builtin"; readonly name: string }
  | { readonly kind: "file"; readonly path: string };

export function* resolveFilename(
  state: ResolverState,
  request: string,
  parent: CjsParent,
  conditions: Conditions,
  globalPaths: readonly string[]
): Effect<CjsResult> {
  const builtin = state.requirableBuiltin(request);
  if (builtin !== undefined) return { kind: "builtin", name: builtin };
  let paths: readonly string[];
  if (request[0] !== "." || (request.length > 1 && request[1] !== "." && request[1] !== "/")) {
    const own = parent.paths ?? (parent.filename === undefined ? [] : nodeModulePaths(dirname(parent.filename)));
    paths = [...own, ...globalPaths];
  } else {
    paths = parent.filename === undefined ? [parent.cwd] : [dirname(parent.filename)];
  }
  const parentPath = parent.filename;
  if (request[0] === "#" && parentPath !== undefined) {
    const pkg = yield* getNearestParentPackageJson(state.packageJson, parentPath);
    if (pkg !== null && pkg.imports !== undefined && pkg.imports !== null) {
      try {
        return {
          kind: "file",
          path: yield* finalizeEsmResolution(
            state,
            yield* packageImportsResolve(state, request, pathToFileUrl(parentPath), conditions),
            parentPath
          )
        };
      } catch (error) {
        if (error instanceof ResolutionError && error.code === "ERR_MODULE_NOT_FOUND")
          throw errors.cjsEsmNotFound(request);
        throw error;
      }
    }
  }
  const substituted = yield* state.substituteRequire(request, parent, conditions);
  if (substituted !== undefined) return { kind: "file", path: substituted };
  const self = yield* trySelf(state, parentPath, request, conditions);
  if (self !== false) return { kind: "file", path: self };
  const filename = yield* findPath(state, request, paths, conditions);
  if (filename !== false) return { kind: "file", path: filename };
  throw errors.cjsNotFound(request, parentPath === undefined ? [] : [parentPath]);
}
