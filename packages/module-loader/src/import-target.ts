/**
 * Where an `import` of a resolved module points in the virtual URL space, or the load error
 * Node raises for it (unknown builtin, URL scheme, import attributes). Static imports use it
 * in the helper; `import()` uses it in the worker at call time.
 */
import { NODE_BUILTINS } from "./builtins/generated.ts";
import { pathToFileUrl } from "./paths.ts";
import type { ResolutionFailure } from "./resolver/errors.ts";
import { extname } from "./resolver/format.ts";
import type { Resolution } from "./resolver/resolver.ts";
import { moduleUrl } from "./urls.ts";

export type ImportAttributes = ReadonlyArray<readonly [string, string]>;

export type ImportTarget =
  | { readonly kind: "url"; readonly url: string; readonly blankAttributes: boolean }
  | { readonly kind: "failure"; readonly failure: ResolutionFailure };

function failed(
  code: ResolutionFailure["code"],
  message: string,
  errorClass: ResolutionFailure["errorClass"]
): ImportTarget {
  return { kind: "failure", failure: { code, message, errorClass } };
}

/** `conditions` are the importing process's user conditions, which the target's own imports resolve with. */
export function importTarget(
  resolution: Resolution,
  attributes: ImportAttributes,
  phase: "source" | "defer" | null,
  conditions: readonly string[] = []
): ImportTarget {
  switch (resolution.kind) {
    case "builtin":
      return NODE_BUILTINS.exports[resolution.name] === undefined
        ? failed("ERR_UNKNOWN_BUILTIN_MODULE", `No such built-in module: node:${resolution.name}`, "Error")
        : { kind: "url", url: moduleUrl({ kind: "builtin", name: resolution.name }), blankAttributes: false };
    case "url":
      if (resolution.url.startsWith("data:")) return { kind: "url", url: resolution.url, blankAttributes: false };
      return failed(
        "ERR_UNSUPPORTED_ESM_URL_SCHEME",
        `Only URLs with a scheme in: file, data, and node are supported by the default ESM loader. Received protocol '${new URL(resolution.url).protocol}'`,
        "Error"
      );
    case "file": {
      const unsupported = attributes.find(([key, value]) => key !== "type" || value !== "json");
      if (unsupported !== undefined)
        return failed(
          "ERR_IMPORT_ATTRIBUTE_UNSUPPORTED",
          `Import attribute "${unsupported[0]}" with value "${unsupported[1]}" is not supported`,
          "TypeError"
        );
      const href = pathToFileUrl(resolution.path).href;
      const typedJson = attributes.some(([key]) => key === "type");
      const isJson = extname(resolution.path) === ".json";
      if (typedJson && !isJson)
        return failed("ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE", `Module "${href}" is not of type "json"`, "TypeError");
      if (isJson && !typedJson)
        return failed(
          "ERR_IMPORT_ATTRIBUTE_MISSING",
          `Module "${href}" needs an import attribute of "type: json"`,
          "TypeError"
        );
      if (phase === "source")
        return { kind: "url", url: moduleUrl({ kind: "raw", path: resolution.path }), blankAttributes: false };
      return {
        kind: "url",
        url: moduleUrl({ kind: "module", path: resolution.path, search: resolution.search, conditions }),
        blankAttributes: isJson
      };
    }
  }
}
