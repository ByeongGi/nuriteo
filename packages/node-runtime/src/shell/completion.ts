/**
 * Tab completion for the terminal shell: command names in command position, package scripts and
 * subcommands after npm, pnpm, yarn and bun, and file paths elsewhere (directories end in `/`).
 * It mirrors the kernel shell's completer (process-runtime/src/shell/interactive.ts) for the
 * shell that runs when the virtual kernel is off.
 */

/** The ShellRuntime's own builtins, completed with the registry's commands. */
export const SHELL_BUILTINS: readonly string[] = [
  "bg",
  "cd",
  "export",
  "fg",
  "history",
  "jobs",
  "kill",
  "sh",
  "unset",
  "wait"
];

export interface CompletionContext {
  readonly cwd: string;
  /** Command names: the registry's and the programs on PATH; SHELL_BUILTINS are added. */
  readonly commands: readonly string[];
  /** Absolute paths of the files the shell sees; their parent folders count as directories. */
  readonly paths: readonly string[];
  /** Folders with no files in them, also absolute. */
  readonly directories?: readonly string[];
  /** `scripts` of the package.json in `cwd`. */
  readonly scripts: readonly string[];
  readonly home?: string;
}

/** How many characters before the cursor to replace, and with what: escaped, a lone match ending in a space or `/`. */
export interface CompletionResult {
  readonly replace: number;
  readonly candidates: readonly string[];
}

const MANAGER_COMMANDS: Readonly<Record<string, readonly string[]>> = {
  npm: ["ci", "exec", "init", "install", "ls", "run", "start", "test", "uninstall", "update"],
  pnpm: ["add", "dlx", "exec", "install", "list", "remove", "run", "update"],
  yarn: ["add", "dlx", "install", "remove", "run", "up"],
  bun: ["add", "install", "remove", "run", "x"]
};

const escapeWord = (text: string): string => text.replace(/([\s'"\\$`&|;<>()*?[\]#~!{}])/g, "\\$1");

export function completeCommandLine(before: string, context: CompletionContext): CompletionResult {
  const match = /(?:^|[^\\])((?:\\.|[^\s;&|<>()])*)$/.exec(before);
  const raw = match?.[1] ?? "";
  const word = raw.replace(/\\(.)/g, "$1");
  const head = before.slice(0, before.length - raw.length);
  const managed = word.includes("/") ? undefined : managerWords(head, context.scripts);
  if (managed !== undefined) return words(raw.length, managed, word);
  if (/(^|[;&|(]|&&|\|\|)\s*$/.test(head) && !word.includes("/")) {
    return words(raw.length, [...SHELL_BUILTINS, ...context.commands], word);
  }
  const slash = word.lastIndexOf("/");
  const dir = slash === -1 ? "" : word.slice(0, slash + 1);
  const prefix = word.slice(slash + 1);
  const home = context.home ?? context.cwd;
  const base = normalize(dir.startsWith("~/") ? `${home}/${dir.slice(2)}` : dir, context.cwd);
  const entries = new Map<string, boolean>();
  const inside = base === "/" ? "/" : `${base}/`;
  for (const path of context.paths) {
    if (!path.startsWith(inside)) continue;
    const [name, ...rest] = path.slice(inside.length).split("/");
    if (name) entries.set(name, (entries.get(name) ?? false) || rest.length > 0);
  }
  for (const path of context.directories ?? []) {
    if (!path.startsWith(inside)) continue;
    const [name] = path.slice(inside.length).split("/");
    if (name) entries.set(name, true);
  }
  const candidates = [...entries]
    .filter(([name]) => name.startsWith(prefix) && (prefix.startsWith(".") || !name.startsWith(".")))
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, directory]) => `${escapeWord(dir + name)}${directory ? "/" : ""}`);
  if (candidates.length === 1 && !(candidates[0] as string).endsWith("/")) candidates[0] += " ";
  return { replace: raw.length, candidates };
}

/** The words a package manager takes where `head` ends, or undefined anywhere else. */
function managerWords(head: string, scripts: readonly string[]): string[] | undefined {
  const match = /(?:^|[;&|(]\s*)(npm|pnpm|yarn|bun)\s+(?:(run|run-script)\s+)?$/.exec(head);
  const manager = match?.[1];
  if (manager === undefined) return undefined;
  if (match?.[2] !== undefined) return [...scripts];
  if (manager === "npm") return [...(MANAGER_COMMANDS.npm ?? [])];
  return [...scripts, ...(MANAGER_COMMANDS[manager] ?? [])];
}

function words(replace: number, names: readonly string[], word: string): CompletionResult {
  const candidates = [...new Set(names)].filter((name) => name.startsWith(word)).sort();
  return {
    replace,
    candidates: candidates.length === 1 ? [`${escapeWord(candidates[0] as string)} `] : candidates.map(escapeWord)
  };
}

function normalize(path: string, cwd: string): string {
  const parts = (path.startsWith("/") ? path : `${cwd}/${path}`).split("/");
  const normalized: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") normalized.pop();
    else normalized.push(part);
  }
  return `/${normalized.join("/")}`;
}
