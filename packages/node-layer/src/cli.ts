import { CLI_ALIASES, CLI_OPTIONS } from "./generated/node-data.ts";
import type { CliOption, CliOptionValue } from "./generated/node-data.ts";

/** The `lib/internal/main/*` module node.cc's StartExecution picks for a command line. */
export type NodeMain = "run_main_module" | "watch_mode" | "eval_string" | "eval_stdin";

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
/** node_options.h's kAllowedInEnvvar. */
const ALLOWED_IN_ENVVAR = 0;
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

/**
 * node_options.cc ParseNodeOptionsEnvVar, as Node 26's options.parseNodeOptionsEnvVar exposes it:
 * a space outside quotes ends a word, a double quote toggles quoting without starting one, and a
 * backslash inside quotes takes the next character. The error is the first one Node reports.
 */
export function parseNodeOptionsEnvVar(text: string): { readonly words: string[]; readonly error: string | undefined } {
  const words: string[] = [];
  let inString = false;
  let startNew = true;
  for (let at = 0; at < text.length; at += 1) {
    let char = text[at] ?? "";
    if (char === "\\" && inString) {
      if (at + 1 === text.length) return { words, error: "invalid value for NODE_OPTIONS (invalid escape)\n" };
      char = text[(at += 1)] ?? "";
    } else if (char === " " && !inString) {
      startNew = true;
      continue;
    } else if (char === '"') {
      inString = !inString;
      continue;
    }
    if (startNew) {
      words.push(char);
      startNew = false;
    } else {
      words[words.length - 1] += char;
    }
  }
  return { words, error: inString ? "invalid value for NODE_OPTIONS (unterminated string)\n" : undefined };
}

/** NODE_OPTIONS as node_options.cc splits it: on spaces, with double quotes and backslash escapes. */
export function splitNodeOptions(text: string): string[] {
  const words: string[] = [];
  let word: string | undefined;
  let quoted = false;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at] ?? "";
    if (char === "\\" && quoted && at + 1 < text.length) {
      word = (word ?? "") + (text[(at += 1)] ?? "");
    } else if (char === '"') {
      quoted = !quoted;
      word ??= "";
    } else if (char === " " && !quoted) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else {
      word = (word ?? "") + char;
    }
  }
  if (word !== undefined) words.push(word);
  return words;
}

/**
 * Reads Node's command line as node_options.cc does for the options this layer honors. Options
 * from `nodeOptions` (the NODE_OPTIONS variable) apply first and do not show in `execArgv`; one
 * Node keeps out of the variable fails as Node fails, with status 9.
 */
export function parseNodeCommand(argv: readonly string[], nodeOptions = ""): NodeCommand {
  const options = new Map<string, CliOptionValue>();
  const execArgv: string[] = [];
  const argv0 = argv[0] ?? "node";
  const fromEnv = splitNodeOptions(nodeOptions);
  const envEnd = consume(argv0, fromEnv, 0, options, undefined);
  if (envEnd < fromEnv.length) throw new NodeCliError(`${argv0}: ${fromEnv[envEnd] ?? ""} is not allowed in NODE_OPTIONS`);
  const at = consume(argv0, argv, 1, options, execArgv);
  checkOpenSSLOptions(argv0, options);
  const rest = argv.slice(at);
  if (options.has("--eval")) return { argv: [argv0, ...rest], execArgv, options, main: "eval_string" };
  if (rest.length > 0 && rest[0] !== "-") {
    // node.cc StartExecution: `--watch` (or `--watch-path`) runs lib/internal/main/watch_mode.js, which
    // spawns the script as a child without the watch options and restarts it when a file it loaded changes.
    const paths = options.get("--watch-path");
    const watching = options.get("--watch") === true || (Array.isArray(paths) && paths.length > 0);
    return { argv: [argv0, ...rest], execArgv, options, main: watching ? "watch_mode" : "run_main_module" };
  }
  return { argv: [argv0, ...rest], execArgv, options, main: "eval_stdin" };
}

/** PerProcessOptions::CheckOptions' OpenSSL checks (src/node_options.cc): every error, each on its line, before any JS runs. */
function checkOpenSSLOptions(argv0: string, options: ReadonlyMap<string, CliOptionValue>): void {
  const errors: string[] = [];
  if (options.get("--use-openssl-ca") === true && options.get("--use-bundled-ca") === true) errors.push("either --use-openssl-ca or --use-bundled-ca can be used, not both");
  const heap = Number(options.get("--secure-heap") ?? 0);
  if (heap >= 2) {
    const powerOfTwo = (value: number): boolean => (value & (value - 1)) === 0;
    if (!powerOfTwo(heap)) errors.push("--secure-heap must be a power of 2");
    const min = Math.max(2, Math.min(heap, Number(options.get("--secure-heap-min") ?? 2), 2 ** 31 - 1));
    if (!powerOfTwo(min)) errors.push("--secure-heap-min must be a power of 2");
  }
  if (errors.length > 0) throw new NodeCliError(errors.map((error) => `${argv0}: ${error}`).join("\n"));
}

/** Parses option words from `start` into `options`; returns where the options end. `execArgv` is undefined for NODE_OPTIONS. */
function consume(argv0: string, words: readonly string[], start: number, options: Map<string, CliOptionValue>, execArgv: string[] | undefined): number {
  const fromEnv = execArgv === undefined;
  let at = start;
  for (; at < words.length; at += 1) {
    const word = words[at] ?? "";
    if (word === "--" && !fromEnv) return at + 1;
    if (word === "-" || !word.startsWith("-")) break;
    const equals = word.startsWith("--") ? word.indexOf("=") : -1;
    const name = equals === -1 ? word : word.slice(0, equals);
    let inline = equals === -1 ? undefined : word.slice(equals + 1);
    execArgv?.push(word);
    if (inline === undefined && isV8Flag(word)) continue;
    let names = ALIASES.get(name) ?? [name];
    // `-p <code>` is `-pe <code>` (the "--print <arg>" alias) when no --eval came first.
    if ((name === "-p" || name === "--print") && inline === undefined && !options.has("--eval") && at + 1 < words.length && !(words[at + 1] ?? "-").startsWith("-")) {
      names = ["--print", "--eval"];
    }
    for (const canonical of names) {
      const negated = canonical.startsWith("--no-") ? OPTIONS.get(`--${canonical.slice(5)}`) : undefined;
      const option = OPTIONS.get(canonical) ?? negated;
      if (option === undefined) throw new NodeCliError(`${argv0}: bad option: ${word}`);
      if (fromEnv && option.envVarSettings !== ALLOWED_IN_ENVVAR) throw new NodeCliError(`${argv0}: ${word} is not allowed in NODE_OPTIONS`);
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
        const next = words[at];
        if (next === undefined) throw new NodeCliError(`${argv0}: ${word} requires an argument`);
        execArgv?.push(next);
        inline = next;
      }
      setValue(options, option, inline);
      inline = undefined;
    }
  }
  return at;
}
