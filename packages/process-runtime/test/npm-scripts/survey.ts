/**
 * Real `package.json` scripts against the shell: what fraction parse as `sh` (dash) scripts, which
 * constructs fail, and which use only commands this runtime ships (utilities, builtins, `node`).
 *
 *   node packages/process-runtime/test/npm-scripts/survey.ts CORPUS.json [--write runnable.json]
 *
 * CORPUS.json is `{ packages, withScripts: [{ id, scripts: { name: command } }] }`, collected from
 * installed node_modules trees.
 */
import fs from "node:fs";

import { UTILITIES } from "../../src/coreutils/registry.ts";
import type { Command, List, Word, WordPart } from "../../src/shell/ast.ts";
import { builtinTable } from "../../src/shell/builtins.ts";
import { Parser, ShellSyntaxError, literalText } from "../../src/shell/parser.ts";

type Corpus = {
  readonly packages: number;
  readonly withScripts: readonly { readonly id: string; readonly scripts: Readonly<Record<string, string>> }[];
};

const [corpusPath, ...rest] = process.argv.slice(2);
if (corpusPath === undefined) throw new Error("usage: survey.ts CORPUS.json [--write runnable.json]");
const writeAt = rest.indexOf("--write");
const corpus = JSON.parse(fs.readFileSync(corpusPath, "utf8")) as Corpus;

const builtins = builtinTable(false);
const SHIPPED = new Set([
  ...Object.keys(UTILITIES),
  "sh",
  "bash",
  "env",
  "node",
  ...builtins.special.keys(),
  ...builtins.regular.keys()
]);

/** Command names a script runs, as far as they are literal; `undefined` stands for a computed name. */
function commandNames(list: List, into: Set<string | undefined>): void {
  const word = (parts: Word): void => {
    for (const part of parts) visitPart(part);
  };
  const visitPart = (part: WordPart): void => {
    if (part.kind === "command") commandNames(part.body, into);
    else if (part.kind === "dquote") for (const inner of part.parts) visitPart(inner);
    else if (part.kind === "param" && part.arg !== undefined) word(part.arg);
  };
  const command = (node: Command): void => {
    switch (node.kind) {
      case "simple": {
        const name = node.words[0];
        if (name !== undefined) into.add(literalText(name));
        for (const each of node.words) word(each);
        for (const assignment of node.assignments) word(assignment.value);
        break;
      }
      case "function":
        command(node.body);
        break;
      case "subshell":
      case "group":
        commandNames(node.body, into);
        break;
      case "if":
        for (const clause of node.clauses) {
          commandNames(clause.test, into);
          commandNames(clause.body, into);
        }
        if (node.otherwise !== undefined) commandNames(node.otherwise, into);
        break;
      case "loop":
        commandNames(node.test, into);
        commandNames(node.body, into);
        break;
      case "for":
        commandNames(node.body, into);
        break;
      case "case":
        for (const item of node.items) commandNames(item.body, into);
        break;
      default:
        break;
    }
  };
  for (const item of list)
    for (const pipeline of [item.andOr.first, ...item.andOr.rest.map((entry) => entry.pipeline)])
      for (const each of pipeline.commands) command(each);
}

/** What a syntax error is about, folded into a short category. */
function category(message: string, script: string): string {
  if (/\[\[/.test(script)) return "[[ ]] (bash)";
  if (/\$\{[^}]*[/:^,][^}]*\}/.test(script) && /Bad substitution/.test(message))
    return "${var/...} or ${var:...} (bash)";
  if (/Bad substitution/.test(message)) return "bad substitution";
  if (/&>/.test(script)) return "&> (bash)";
  return message.replace(/"[^"]*"/g, '"…"');
}

let total = 0;
let parsed = 0;
const failures = new Map<string, { count: number; example: string }>();
const unknown = new Map<string, number>();
const runnable: { id: string; name: string; script: string }[] = [];
for (const pkg of corpus.withScripts) {
  for (const [name, script] of Object.entries(pkg.scripts)) {
    total += 1;
    let list: List;
    try {
      list = new Parser(script, { bash: false, aliases: new Map() }).parseAll();
    } catch (error) {
      if (!(error instanceof ShellSyntaxError)) throw error;
      const key = category(error.message, script);
      const entry = failures.get(key) ?? { count: 0, example: `${pkg.id} ${name}: ${script}` };
      entry.count += 1;
      failures.set(key, entry);
      continue;
    }
    parsed += 1;
    const names = new Set<string | undefined>();
    commandNames(list, names);
    const missing = [...names].filter(
      (command) => command === undefined || (!SHIPPED.has(command) && !command.includes("/"))
    );
    if (missing.length === 0) runnable.push({ id: pkg.id, name, script });
    for (const command of missing)
      unknown.set(command ?? "<computed>", (unknown.get(command ?? "<computed>") ?? 0) + 1);
  }
}

const percent = (part: number): string => `${((100 * part) / total).toFixed(1)}%`;
console.log(`packages ${corpus.packages}, with scripts ${corpus.withScripts.length}, scripts ${total}`);
console.log(`parse as sh: ${parsed}/${total} (${percent(parsed)})`);
console.log(
  `use only shipped commands (utilities, builtins, node, ./path): ${runnable.length}/${total} (${percent(runnable.length)})`
);
console.log("parse failures by construct:");
for (const [key, { count, example }] of [...failures].sort((a, b) => b[1].count - a[1].count))
  console.log(`  ${String(count).padStart(4)}  ${key}  e.g. ${example.slice(0, 140)}`);
console.log("commands not shipped, by scripts using them (top 40):");
for (const [command, count] of [...unknown].sort((a, b) => b[1] - a[1]).slice(0, 40))
  console.log(`  ${String(count).padStart(4)}  ${command}`);
const target = writeAt === -1 ? undefined : rest[writeAt + 1];
if (target !== undefined) fs.writeFileSync(target, JSON.stringify(runnable, null, 1));
