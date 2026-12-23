/**
 * How a run is reported. The runner below is written next to the fixtures and run by host Node
 * and by Node in the Chrome kernel alike: `node __runner.mjs <root> <case>...` imports each
 * case's main.js in turn in one process, calls its default export, and prints one Outcome per
 * case as a JSON line.
 */
export type RunError = {
  readonly name: string;
  readonly code: unknown;
  readonly message: string;
  readonly stack: string;
  readonly causes: readonly string[];
};
export type Outcome = { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: RunError };

export const RUNNER = "__runner.mjs";

export const RUNNER_SOURCE = `import path from "node:path";
import { pathToFileURL } from "node:url";
const serialize = (value) => JSON.stringify(value, (_key, item) => (typeof item === "function" ? "[function]" : typeof item === "bigint" ? \`\${item}n\` : item)) ?? "undefined";
function causes(error) {
  const found = [];
  for (let cause = error instanceof Error ? error.cause : undefined; cause instanceof Error && found.length < 10; cause = cause.cause) found.push(\`\${cause.message}\${"code" in cause ? \` [\${String(cause.code)}]\` : ""}\`);
  return found;
}
const describe = (error) => {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return error instanceof Error ? { name: error.name, code, message: error.message, stack: error.stack ?? "", causes: causes(error) } : { name: "thrown", code, message: String(error), stack: "", causes: [] };
};
const [root, ...cases] = process.argv.slice(2);
for (const name of cases) {
  let outcome;
  try {
    const namespace = await import(pathToFileURL(path.join(root, name, "main.js")).href);
    const exported = namespace.default;
    outcome = { ok: true, value: serialize(typeof exported === "function" ? await exported() : exported) };
  } catch (error) {
    outcome = { ok: false, error: describe(error) };
  }
  process.stdout.write(\`\${JSON.stringify(outcome)}\\n\`);
}
`;
