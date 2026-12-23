/**
 * Host Node as the oracle. Runs with `--expose-internals` so `import` goes through the ESM
 * loader's own `defaultResolve` (`import.meta.resolve` would swallow ERR_MODULE_NOT_FOUND) and
 * `require` through `createRequire(parent).resolve`.
 *
 *   node --expose-internals oracle.ts < pairs.json > answers.json
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

type Pair = { readonly mode: "import" | "require"; readonly parent: string; readonly specifier: string };
export type Answer =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly code: string; readonly message: string };

const internal = createRequire(import.meta.url);
const resolveModule: unknown = internal("internal/modules/esm/resolve");
if (
  typeof resolveModule !== "object" ||
  resolveModule === null ||
  !("defaultResolve" in resolveModule) ||
  typeof resolveModule.defaultResolve !== "function"
) {
  throw new Error("run with --expose-internals");
}
const defaultResolve = resolveModule.defaultResolve;

function answer(run: () => unknown): Answer {
  try {
    return { ok: true, value: String(run()) };
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "THROWN";
    return { ok: false, code, message: error instanceof Error ? error.message : String(error) };
  }
}

const pairs: Pair[] = JSON.parse(fs.readFileSync(0, "utf8"));
const answers = pairs.map((pair) =>
  pair.mode === "import"
    ? answer(() => {
        const result: unknown = defaultResolve(pair.specifier, { parentURL: pathToFileURL(pair.parent).href });
        return typeof result === "object" && result !== null && "url" in result ? result.url : result;
      })
    : answer(() => createRequire(pair.parent).resolve(pair.specifier))
);
process.stdout.write(JSON.stringify(answers));
