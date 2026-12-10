/**
 * Host Node on the same fixtures: `node node-oracle.ts <root> <case>...` prints one Outcome per
 * case as a JSON line. Cases run in order in one process, as they do in one Chrome guest.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

import { runEntry } from "./outcome.ts";

const [root, ...cases] = process.argv.slice(2);
if (root === undefined) throw new Error("usage: node-oracle.ts <root> <case>...");
for (const name of cases) {
  const outcome = await runEntry(() => import(pathToFileURL(path.join(root, name, "main.js")).href));
  process.stdout.write(`${JSON.stringify(outcome)}\n`);
}
