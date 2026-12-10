import { CLI_ALIASES, CLI_OPTIONS } from "./generated/node-data.ts";
import type { CliOption, CliOptionValue } from "./generated/node-data.ts";

/** The `lib/internal/main/*` module node.cc's StartExecution picks for a command line. */
export type NodeMain = "run_main_module" | "eval_string" | "eval_stdin";

/** A parsed `node [options] [script | -e code | -] [args]`. */
export type NodeCommand = {
  /** The C++ side's argv: `argv0`, then the script (or `-`) and its arguments; lib/ puts execPath in slot 0. */
  readonly argv: readonly string[];
  /** The option words as given, for `process.execArgv`. */
  readonly execArgv: readonly string[];
  /** Option values the command line set, by canonical name. */
  readonly options: ReadonlyMap<string, CliOptionValue>;
  readonly main: NodeMain;
};

/** `node: bad option` and friends: Node prints the message and exits 9 before any JS runs. */
export class NodeCliError extends Error {
  readonly exitCode = 9;
}

const OPTIONS = new Map<string, CliOption>(CLI_OPTIONS.map((option) => [option.name, option]));
const ALIASES = new Map<string, readonly string[]>(CLI_ALIASES);
const TAKES_VALUE = new Set(["integer", "uinteger", "string", "stringList", "hostPort"]);

/**
 * Boolean V8 flags. Node hands a word it does not know to V8, which takes `--flag`, `--no-flag`, and
 * `_` for `-`; there is no V8 here, so the ones known to be passed are accepted and ignored.
 */
const V8_FLAGS = new Set(["turbo-fast-api-calls"]);
const isV8Flag = (word: string): boolean => {
  const name = word.slice(2).replaceAll("_", "-");
  return word.startsWith("--") && (V8_FLAGS.has(name) || (name.startsWith("no-") && V8_FLAGS.has(name.slice(3))));
};

function setValue(options: Map<string, CliOptionValue>, option: CliOption, value: string): void {
  switch (option.type) {
    case "stringList": {
      const list = options.get(option.name);
      options.set(option.name, [...(Array.isArray(list) ? list : []), value]);
      return;
    }
    case "integer":
    case "uinteger":
      options.set(option.name, Number(value));
      return;
    case "hostPort": {
      const at = value.lastIndexOf(":");
      options.set(option.name, at === -1 ? { host: "127.0.0.1", port: Number(value) } : { host: value.slice(0, at), port: Number(value.slice(at + 1)) });
      return;
    }
    default:
      options.set(option.name, value);
  }
}

/** Reads Node's command line as node_options.cc does for the options this layer honors. */
export function parseNodeCommand(argv: readonly string[]): NodeCommand {
  const options = new Map<string, CliOptionValue>();
  const execArgv: string[] = [];
  let at = 1;
  for (; at < argv.length; at += 1) {
    const word = argv[at] ?? "";
    if (word === "--") {
      at += 1;
      break;
    }
    if (word === "-" || !word.startsWith("-")) break;
    const equals = word.startsWith("--") ? word.indexOf("=") : -1;
    const name = equals === -1 ? word : word.slice(0, equals);
    let inline = equals === -1 ? undefined : word.slice(equals + 1);
    execArgv.push(word);
    if (inline === undefined && isV8Flag(word)) continue;
    let names = ALIASES.get(name) ?? [name];
    // `-p <code>` is `-pe <code>` (the "--print <arg>" alias) when no --eval came first.
    if ((name === "-p" || name === "--print") && inline === undefined && !options.has("--eval") && at + 1 < argv.length && !(argv[at + 1] ?? "-").startsWith("-")) {
      names = ["--print", "--eval"];
    }
    for (const canonical of names) {
      const negated = canonical.startsWith("--no-") ? OPTIONS.get(`--${canonical.slice(5)}`) : undefined;
      const option = OPTIONS.get(canonical) ?? negated;
      if (option === undefined) throw new NodeCliError(`${argv[0] ?? "node"}: bad option: ${word}`);
      if (option === negated) {
        options.set(option.name, false);
        continue;
      }
      if (!TAKES_VALUE.has(option.type)) {
        if (option.type === "boolean") options.set(option.name, true);
        continue;
      }
      if (inline === undefined) {
        at += 1;
        const next = argv[at];
        if (next === undefined) throw new NodeCliError(`${argv[0] ?? "node"}: ${word} requires an argument`);
        execArgv.push(next);
        inline = next;
      }
      setValue(options, option, inline);
      inline = undefined;
    }
  }
  const rest = argv.slice(at);
  const argv0 = argv[0] ?? "node";
  if (options.has("--eval")) return { argv: [argv0, ...rest], execArgv, options, main: "eval_string" };
  if (rest.length > 0 && rest[0] !== "-") return { argv: [argv0, ...rest], execArgv, options, main: "run_main_module" };
  return { argv: [argv0, ...rest], execArgv, options, main: "eval_stdin" };
}
