// The await rewrite (async-context.ts) for ES modules the browser links itself, for the module
// helper that serves them (module-loader/src/helper). The helper runs no Node lib/, so it loads the
// same vendored acorn directly: a UMD script that a bundler gives as CommonJS exports and a browser
// evaluating it as a module leaves on `globalThis.acorn`.
// @ts-expect-error The vendored acorn is a script with no type declarations.
import * as vendored from "../third_party/node/deps/acorn/acorn/dist/acorn.js";

import type { SourceRewrite } from "../../module-loader/src/transform/source-rewrite.ts";
import type { Acorn } from "./async-context.ts";
import { awaitRewriter } from "./async-context.ts";

function loadAcorn(): Acorn {
  const candidates: unknown[] = [vendored, Reflect.get(Object(vendored), "default"), Reflect.get(globalThis, "acorn")];
  const found = candidates.find((candidate) => typeof Reflect.get(Object(candidate), "parse") === "function");
  if (found === undefined) throw new Error("the vendored acorn did not load");
  return found as Acorn;
}

/** The rewrite each ES module source gets before the browser compiles it. */
export function moduleAwaitRewrite(): SourceRewrite {
  const rewrite = awaitRewriter(loadAcorn(), "module");
  return (source) => rewrite(source);
}
