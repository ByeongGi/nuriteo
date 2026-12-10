import { init as initCjs, parse as parseCjsSource } from "../../vendor/cjs-module-lexer/lexer.mjs";
import { init as initEsm, parse as parseEsmSource } from "../../vendor/es-module-lexer/lexer.js";
import type { Import } from "../../vendor/es-module-lexer/lexer.js";

let ready: Promise<void> | undefined;

/** Compiles both lexers' wasm. Browsers refuse large synchronous compiles off a worker, so this is async. */
export function initLexers(): Promise<void> {
  ready ??= Promise.all([initEsm(), initCjs()]).then(() => undefined);
  return ready;
}

export type EsmParse = { readonly imports: readonly Import[]; readonly hasModuleSyntax: boolean };

export function parseEsm(source: string, name: string): EsmParse | { readonly error: string } {
  try {
    const [imports, , , hasModuleSyntax] = parseEsmSource(source, name);
    return { imports, hasModuleSyntax };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export type CjsParse = { readonly exports: readonly string[]; readonly reexports: readonly string[] };

export function parseCjs(source: string, name: string): CjsParse {
  try {
    return parseCjsSource(source, name);
  } catch {
    // A file the lexer cannot read exports nothing by name; its default export still works.
    return { exports: [], reexports: [] };
  }
}
