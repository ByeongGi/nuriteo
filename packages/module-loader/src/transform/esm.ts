/**
 * The serve-time rewrite of an ES module. Every edit keeps the line count, and only static
 * import lines change width, so a stack frame's line and column point at the original:
 *
 *  1. each static `import`/`export ... from` specifier becomes the resolved virtual URL;
 *  2. a failed one becomes an error module's URL, so linking fails with Node's error;
 *  3. a JSON import's `with { type: "json" }` is blanked to spaces (the URL serves a JS facade);
 *  4. `import source` of wasm points at the raw bytes;
 *  5. `import(` becomes `__vkd_(` (same width), resolved at call time as Node does;
 *  6. `import.meta` becomes `__vk_meta()` (same width), a per-file object with `url`,
 *     `filename`, `dirname`, `resolve` and `main`;
 *  7. a leading `#!` becomes `//`, and the first line starts with `__vk_rt.enter();`, which puts
 *     back the async context of the `import()` that is evaluating the module (runtime.ts);
 *  8. after the last line, hoisted helper functions, a self import that registers the
 *     namespace for `require(esm)` (keeping the request's query so it is the same instance),
 *     and `//# sourceURL=file://...`.
 */
import type { Import } from "../../vendor/es-module-lexer/lexer.js";
import { pathToFileUrl } from "../paths.ts";
import { LINKED_MARKER } from "../urls.ts";

export type StaticSite = {
  readonly specifier: string;
  /** Specifier text bounds, inside the quotes. */
  readonly start: number;
  readonly end: number;
  readonly statementEnd: number;
  readonly attributes: ReadonlyArray<readonly [string, string]> | null;
  readonly phase: "source" | "defer" | null;
};

export type EsmScan = {
  readonly statics: readonly StaticSite[];
  /** Offsets of the `import` keyword of each `import(...)` call. */
  readonly dynamics: readonly number[];
  readonly metas: readonly { readonly start: number; readonly end: number }[];
};

export function scanEsm(imports: readonly Import[]): EsmScan {
  const statics: StaticSite[] = [];
  const dynamics: number[] = [];
  const metas: { start: number; end: number }[] = [];
  for (const entry of imports) {
    switch (entry.type) {
      case "static":
      case "reexport-star":
        if (entry.typeOnly) break;
        statics.push({
          specifier: entry.specifier,
          start: entry.start,
          end: entry.end,
          statementEnd: entry.importEnd,
          attributes: entry.attributes,
          phase: entry.phase
        });
        break;
      case "dynamic":
        // `import.source(...)` and `import.defer(...)` are left to the engine.
        if (entry.phase === null) dynamics.push(entry.importStart);
        break;
      case "import-meta":
        metas.push({ start: entry.start, end: entry.end });
        break;
    }
  }
  return { statics, dynamics, metas };
}

export type StaticTarget = {
  readonly url: string;
  /** Blank the `with { ... }` clause: the URL serves JavaScript for a JSON import. */
  readonly blankAttributes: boolean;
};

export type EsmSelf = {
  readonly path: string;
  /** The URL this module was requested at, query included; null for a module `require` never reaches (evaluated source). */
  readonly url: string | null;
  /** A prelink module to import before this one runs (helper/module-host.ts), if any. */
  readonly prelink: string | null;
};

const DYNAMIC_HOOK = "__vkd_";
const META_HOOK = "__vk_meta()";

/** Same-width filler: keeps newlines so later lines do not move. */
function blank(text: string): string {
  return text.replace(/[^\n\r]/g, " ");
}

function padded(replacement: string, original: string): string {
  if (original.length === replacement.length) return replacement;
  return replacement + blank(original.slice(Math.min(replacement.length, original.length)));
}

type Edit = { readonly start: number; readonly end: number; readonly text: string };

export function renderEsm(source: string, scan: EsmScan, targets: readonly StaticTarget[], self: EsmSelf): string {
  const edits: Edit[] = [];
  scan.statics.forEach((site, at) => {
    const target = targets[at];
    if (target === undefined) throw new RangeError(`no target for static import ${at}`);
    edits.push({ start: site.start, end: site.end, text: target.url });
    if (target.blankAttributes) {
      const quoteEnd = site.end + 1;
      edits.push({ start: quoteEnd, end: site.statementEnd, text: blank(source.slice(quoteEnd, site.statementEnd)) });
    }
  });
  for (const start of scan.dynamics) edits.push({ start, end: start + 6, text: DYNAMIC_HOOK });
  for (const meta of scan.metas)
    edits.push({ start: meta.start, end: meta.end, text: padded(META_HOOK, source.slice(meta.start, meta.end)) });
  if (source.startsWith("#!")) edits.push({ start: 0, end: 2, text: "//" });
  edits.sort((a, b) => a.start - b.start);
  const parts: string[] = ["__vk_rt.enter();"];
  let at = 0;
  for (const edit of edits) {
    parts.push(source.slice(at, edit.start), edit.text);
    at = edit.end;
  }
  parts.push(source.slice(at));
  const path = JSON.stringify(self.path);
  const hooks: string[] = [];
  if (scan.dynamics.length > 0) hooks.push(`function ${DYNAMIC_HOOK}(s,o){return __vk_rt.dynamicImport(s,o,${path})}`);
  if (scan.metas.length > 0) hooks.push(`function __vk_meta(){return __vk_rt.meta(${path})}`);
  const prelink = self.prelink === null ? "" : `import${JSON.stringify(self.prelink)};`;
  const register =
    self.url === null ? "" : `import*as __vk_self from${JSON.stringify(self.url)};__vk_rt.register(${path},__vk_self);`;
  const marker = self.url === null ? "" : `import${JSON.stringify(LINKED_MARKER)};`;
  parts.push(`\n;${hooks.join("")}${prelink}${marker}${register}`, `\n//# sourceURL=${pathToFileUrl(self.path).href}`);
  return parts.join("");
}
