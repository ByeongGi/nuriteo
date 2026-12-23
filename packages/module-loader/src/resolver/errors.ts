/**
 * Resolution failures as data, with Node v26.15.1's codes, classes and message text
 * (`lib/internal/errors.js`). Data crosses the service worker, the URL of an error module and
 * a worker boundary; `toError` makes the thrown object at the end.
 */
import type { ReadFailure } from "../fs.ts";
import { uvMessage } from "./uv-messages.ts";

const RESOLUTION_CODES = [
  "ERR_MODULE_NOT_FOUND",
  "MODULE_NOT_FOUND",
  "ERR_PACKAGE_PATH_NOT_EXPORTED",
  "ERR_PACKAGE_IMPORT_NOT_DEFINED",
  "ERR_UNSUPPORTED_DIR_IMPORT",
  "ERR_INVALID_MODULE_SPECIFIER",
  "ERR_INVALID_PACKAGE_TARGET",
  "ERR_INVALID_PACKAGE_CONFIG",
  "ERR_UNSUPPORTED_RESOLVE_REQUEST",
  "ERR_INVALID_FILE_URL_PATH",
  "ERR_INVALID_URL_SCHEME",
  "ERR_VK_SUBSTITUTE_NOT_INSTALLED",
  // Raised while loading a resolved module rather than while resolving it; they travel the same way.
  "ERR_UNKNOWN_BUILTIN_MODULE",
  "ERR_UNKNOWN_FILE_EXTENSION",
  "ERR_UNSUPPORTED_ESM_URL_SCHEME",
  "ERR_IMPORT_ATTRIBUTE_MISSING",
  "ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE",
  "ERR_IMPORT_ATTRIBUTE_UNSUPPORTED"
] as const;

export type ResolutionCode = (typeof RESOLUTION_CODES)[number];

export function isResolutionCode(value: unknown): value is ResolutionCode {
  return RESOLUTION_CODES.some((code) => code === value);
}

export type ErrorClass = "Error" | "TypeError";

export type ResolutionFailure = {
  readonly code: ResolutionCode;
  readonly message: string;
  readonly errorClass: ErrorClass;
  /** Node's `url` property on ERR_MODULE_NOT_FOUND and ERR_UNSUPPORTED_DIR_IMPORT. */
  readonly url?: string;
  /** CommonJS `requireStack` on MODULE_NOT_FOUND. */
  readonly requireStack?: readonly string[];
};

/** Thrown inside the resolver; carries the failure as data. */
export class ResolutionError extends Error {
  readonly failure: ResolutionFailure;
  constructor(failure: ResolutionFailure) {
    super(failure.message);
    this.name = "ResolutionError";
    this.failure = failure;
  }
  get code(): ResolutionCode {
    return this.failure.code;
  }
}

/** The object Node would throw: an `Error` or `TypeError` with `code` and Node's extra fields. */
export function toError(failure: ResolutionFailure): Error & { code: string } {
  const error = failure.errorClass === "TypeError" ? new TypeError(failure.message) : new Error(failure.message);
  return Object.assign(error, {
    code: failure.code,
    ...(failure.url === undefined ? {} : { url: failure.url }),
    ...(failure.requireStack === undefined ? {} : { requireStack: [...failure.requireStack] })
  });
}

function fail(
  code: ResolutionCode,
  message: string,
  errorClass: ErrorClass = "Error",
  extra: Partial<ResolutionFailure> = {}
): ResolutionError {
  return new ResolutionError({ code, message, errorClass, ...extra });
}

export const errors = {
  moduleNotFound(path: string, base: string, exactUrl: string | null): ResolutionError {
    return fail(
      "ERR_MODULE_NOT_FOUND",
      `Cannot find ${exactUrl === null ? "package" : "module"} '${path}' imported from ${base}`,
      "Error",
      exactUrl === null ? {} : { url: exactUrl }
    );
  },
  packagePathNotExported(pkgPath: string, subpath: string, base: string | undefined): ResolutionError {
    const from = base === undefined ? "" : ` imported from ${base}`;
    return fail(
      "ERR_PACKAGE_PATH_NOT_EXPORTED",
      subpath === "."
        ? `No "exports" main defined in ${pkgPath}package.json${from}`
        : `Package subpath '${subpath}' is not defined by "exports" in ${pkgPath}package.json${from}`
    );
  },
  importNotDefined(specifier: string, packagePath: string | undefined, base: string): ResolutionError {
    return fail(
      "ERR_PACKAGE_IMPORT_NOT_DEFINED",
      `Package import specifier "${specifier}" is not defined${packagePath === undefined ? "" : ` in package ${packagePath}package.json`} imported from ${base}`,
      "TypeError"
    );
  },
  unsupportedDirImport(path: string, base: string, exactUrl: string): ResolutionError {
    return fail(
      "ERR_UNSUPPORTED_DIR_IMPORT",
      `Directory import '${path}' is not supported resolving ES modules imported from ${base}`,
      "Error",
      { url: exactUrl }
    );
  },
  invalidModuleSpecifier(request: string, reason: string, base: string | undefined): ResolutionError {
    return fail(
      "ERR_INVALID_MODULE_SPECIFIER",
      `Invalid module "${request}" ${reason}${base === undefined ? "" : ` imported from ${base}`}`,
      "TypeError"
    );
  },
  invalidPackageTarget(
    pkgPath: string,
    key: string,
    target: unknown,
    isImport: boolean,
    base: string | undefined
  ): ResolutionError {
    const shown = typeof target === "object" && target !== null ? JSON.stringify(target, null, "") : String(target);
    // Node stringifies the target before building the message, so the hint applies to any non-"./" target.
    const relError = !isImport && shown.length > 0 && !shown.startsWith("./");
    const from = base === undefined ? "" : ` imported from ${base}`;
    const hint = relError ? '; targets must start with "./"' : "";
    return fail(
      "ERR_INVALID_PACKAGE_TARGET",
      key === "."
        ? `Invalid "exports" main target ${JSON.stringify(shown)} defined in the package config ${pkgPath}package.json${from}${hint}`
        : `Invalid "${isImport ? "imports" : "exports"}" target ${JSON.stringify(shown)} defined for '${key}' in the package config ${pkgPath}package.json${from}${hint}`
    );
  },
  /** Node 26 src/node_modules.cc GetPackageJSON: a package.json that exists but cannot be read. */
  unreadablePackageConfig(path: string, failure: ReadFailure): ResolutionError {
    return fail(
      "ERR_INVALID_PACKAGE_CONFIG",
      `Cannot read package config ${path}: ${uvMessage(failure.code, failure.errno)}.`
    );
  },
  invalidPackageConfig(path: string, base: string | undefined, message: string | undefined): ResolutionError {
    return fail(
      "ERR_INVALID_PACKAGE_CONFIG",
      `Invalid package config ${path}${base === undefined ? "" : ` while importing ${base}`}${message === undefined ? "" : `. ${message}`}`
    );
  },
  unsupportedResolveRequest(specifier: string, base: string): ResolutionError {
    return fail(
      "ERR_UNSUPPORTED_RESOLVE_REQUEST",
      `Failed to resolve module specifier "${specifier}" from "${base}": Invalid relative URL or base scheme is not hierarchical.`,
      "TypeError"
    );
  },
  cjsNotFound(request: string, requireStack: readonly string[]): ResolutionError {
    const stack = requireStack.length > 0 ? `\nRequire stack:\n- ${requireStack.join("\n- ")}` : "";
    return fail("MODULE_NOT_FOUND", `Cannot find module '${request}'${stack}`, "Error", { requireStack });
  },
  cjsEsmNotFound(request: string): ResolutionError {
    return fail("MODULE_NOT_FOUND", `Cannot find module '${request}'`);
  },
  cjsInvalidMain(filename: string): ResolutionError {
    return fail(
      "MODULE_NOT_FOUND",
      `Cannot find module '${filename}'. Please verify that the package.json has a valid "main" entry`
    );
  },
  fileUrl(code: "ERR_INVALID_FILE_URL_PATH" | "ERR_INVALID_URL_SCHEME", message: string): ResolutionError {
    return fail(code, message, "TypeError");
  }
};
