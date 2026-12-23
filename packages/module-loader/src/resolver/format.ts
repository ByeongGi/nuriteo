/**
 * How a resolved file loads, after Node v26.15.1 `lib/internal/modules/esm/get_format.js`
 * (for `import`) and the extension handlers of `lib/internal/modules/cjs/loader.js` (for
 * `require`). `detect` means the answer depends on the source: Node compiles it as CommonJS
 * and falls back to ESM on module syntax; the transform decides with the lexer.
 */
import type { Effect } from "../fs.ts";
import type { PackageType } from "./package-json.ts";

export type ModuleFormat = "module" | "commonjs" | "json" | "wasm" | "addon";

export type FormatDecision =
  | { readonly kind: "format"; readonly format: ModuleFormat }
  | { readonly kind: "detect" }
  /** An extensionless file in a `type: module` scope: wasm if it starts with the wasm magic, else ESM. */
  | { readonly kind: "wasm-or-module" }
  | { readonly kind: "unknown-extension"; readonly extension: string };

export function extname(path: string): string {
  for (let at = path.length - 1; at > 0; at -= 1) {
    const char = path[at];
    if (char === "/") return "";
    if (char === ".") return path[at - 1] === "/" ? "" : path.slice(at);
  }
  return "";
}

const FIXED: Readonly<Record<string, ModuleFormat>> = {
  ".mjs": "module",
  ".cjs": "commonjs",
  ".json": "json",
  ".wasm": "wasm"
};

function format(value: ModuleFormat): FormatDecision {
  return { kind: "format", format: value };
}

/** Format for `import`; `packageType` comes from the file's package scope. */
export function* importFormat(path: string, packageType: () => Effect<PackageType>): Effect<FormatDecision> {
  const extension = extname(path);
  if (extension === ".js") {
    const type = yield* packageType();
    return type === "none" ? { kind: "detect" } : format(type === "module" ? "module" : "commonjs");
  }
  if (extension === "") {
    const type = yield* packageType();
    if (type === "module") return { kind: "wasm-or-module" };
    if (type === "commonjs") return format("commonjs");
    return { kind: "detect" };
  }
  const fixed = FIXED[extension];
  return fixed === undefined ? { kind: "unknown-extension", extension } : format(fixed);
}

/** Format for `require`: unknown extensions load as CommonJS, `.node` is an addon. */
export function* requireFormat(path: string, packageType: () => Effect<PackageType>): Effect<FormatDecision> {
  const extension = extname(path);
  if (extension === ".json") return format("json");
  if (extension === ".node") return format("addon");
  if (extension === ".mjs") return format("module");
  if (extension === ".cjs") return format("commonjs");
  if (extension !== ".js") return format("commonjs");
  const type = yield* packageType();
  return type === "none" ? { kind: "detect" } : format(type === "module" ? "module" : "commonjs");
}

export const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d] as const;

export function startsWithWasmMagic(bytes: Uint8Array): boolean {
  return WASM_MAGIC.every((byte, at) => bytes[at] === byte);
}
