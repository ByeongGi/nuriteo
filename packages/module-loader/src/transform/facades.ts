/**
 * Generated modules that stand in for files the browser cannot link natively. Each reads its
 * values from the worker runtime (`globalThis.__vk_rt`) and declares its export names
 * statically, so the browser links them like any module.
 */
import type { ResolutionFailure } from "../resolver/errors.ts";
import { moduleUrl } from "../urls.ts";

function exportList(names: readonly string[], firstLocal: number): string {
  return names.map((name, at) => `__vk_e${at + firstLocal} as ${JSON.stringify(name)}`).join(",");
}

function locals(count: number, firstLocal: number): string {
  return Array.from({ length: count }, (_value, at) => `__vk_e${at + firstLocal}`).join(",");
}

/**
 * A CommonJS file as Node's ESM loader presents it: `default` and `module.exports` are
 * `module.exports`, and each name the lexer found is the property's value after the file ran
 * (undefined when it is not an own property). The file runs through the shared `require`.
 */
export function commonJsFacade(path: string, names: readonly string[], prelink: string | null): string {
  const named = names.filter((name) => name !== "default" && name !== "module.exports");
  const bindings = named.length === 0 ? "" : `,${locals(named.length, 0)}`;
  const exported = named.length === 0 ? "" : `,${exportList(named, 0)}`;
  return `${prelink === null ? "" : `import${JSON.stringify(prelink)};`}const[__vk_m${bindings}]=__vk_rt.commonJsNamespace(${JSON.stringify(path)},${JSON.stringify(named)});export{__vk_m as default,__vk_m as "module.exports"${exported}};\n`;
}

/** A built-in module: `default` is the module object and every key Node 24 lists is a named export. */
export function builtinFacade(name: string, names: readonly string[]): string {
  const named = names.filter((exportName) => exportName !== "default");
  const bindings = named.length === 0 ? "" : `,${locals(named.length, 0)}`;
  const exported = named.length === 0 ? "" : `,${exportList(named, 0)}`;
  return `const[__vk_m${bindings}]=__vk_rt.builtinNamespace(${JSON.stringify(name)},${JSON.stringify(named)});export{__vk_m as default${exported}};\n`;
}

/** JSON through the CommonJS cache, so `import` and `require` of one file share one object, as in Node. */
export function jsonFacade(path: string): string {
  return `export default __vk_rt.requireJson(${JSON.stringify(path)});\n`;
}

/**
 * A wasm module instantiated as Node 24 does for `import`: each import module is linked as an
 * ES module and each export becomes a named export.
 */
export function wasmFacade(
  rawUrl: string,
  imports: readonly { readonly module: string; readonly url: string }[],
  exportNames: readonly string[]
): string {
  const lines = imports.map((entry, at) => `import*as __vk_i${at} from${JSON.stringify(entry.url)};`);
  const importObject = imports.map((entry, at) => `${JSON.stringify(entry.module)}:__vk_i${at}`).join(",");
  const values = exportNames.map((name) => `__vk_x[${JSON.stringify(name)}]`).join(",");
  lines.push(
    `const __vk_x=(await __vk_rt.instantiateWasm(${JSON.stringify(rawUrl)},{${importObject}})).instance.exports;`
  );
  // Node unwraps an exported WebAssembly.Global to its value; a mutable one is read once, after instantiation.
  if (exportNames.length > 0) {
    lines.push(
      `const[${locals(exportNames.length, 0)}]=[${values}].map((v)=>v instanceof WebAssembly.Global?v.value:v);export{${exportList(exportNames, 0)}};`
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Imports each listed module before the module that imports this one runs. A failure is
 * ignored: Node would only meet it if and when the `require` that names the module runs. The
 * imports count as pending loads: the importer's linked marker runs before they finish, and
 * without them the process would find its loop empty and its entry unsettled.
 */
export function prelinkModule(urls: readonly string[]): string {
  return `await __vk_rt.loading(Promise.allSettled(${JSON.stringify(urls)}.map((u)=>import(u))));\n`;
}

/**
 * A module that cannot link: it imports a name its own URL does not export. Linking fails
 * before anything in the graph runs, as a Node resolution error does, and the browser's
 * SyntaxError names this URL, from which the runtime recovers the Node error.
 */
export function unresolvedModule(failure: ResolutionFailure): string {
  return `import{__vk_unresolved}from${JSON.stringify(moduleUrl({ kind: "unresolved", failure }))};\n`;
}
