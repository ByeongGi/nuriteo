import { createCommandRegistry, shebangCommand } from "./commands.ts";
import { parseCommandLine } from "./command-line.ts";
import type { CommandList, CommandStep, Redirection, Word, WordPart } from "./command-line.ts";
import { nextShellAction } from "./operators.ts";
import type { RuntimeEnv } from "../types.ts";
import type {
  ShellCommand,
  ShellCommandRegistry,
  ShellCommandResult,
  ShellJobSnapshot,
  ShellOutputSink,
  ShellOutputStream,
  ShellRunOptions,
  ShellRunResult,
  ShellRuntimeOptions
} from "./types.ts";

/** What a command list runs against: the shell itself in the foreground, a copy for jobs and `$(...)`. */
interface ExecState {
  cwd: string;
  env: RuntimeEnv;
  lastExitCode: number;
}

type Signal = "SIGINT" | "SIGTERM" | "SIGKILL";

interface Job {
  readonly id: number;
  readonly pid: number;
  readonly command: string;
  readonly controller: AbortController;
  state: "running" | "done";
  exitCode: number | null;
  /** Report "Done" when it ends; off once `fg` or `wait` waits for it. */
  notify: boolean;
  done: Promise<number>;
}

/** `$$`: the shell has no process of its own here, so a fixed number stands for it. */
const SHELL_PID = 1;
const FIRST_JOB_PID = 1000;

class RedirectError extends Error {}

/** A run's output: kept within `maxBytes` for the result, and passed on whole to the sink as it arrives. */
class RunOutput {
  stdout = "";
  stderr = "";
  droppedBytes = 0;
  readonly #maxBytes: number;
  readonly #sink: ShellOutputSink | undefined;

  constructor(maxBytes: number, sink: ShellOutputSink | undefined) {
    this.#maxBytes = maxBytes;
    this.#sink = sink;
  }

  emit(stream: ShellOutputStream, data: string): void {
    if (!data) return;
    const other = stream === "stdout" ? this.stderr : this.stdout;
    const appended = appendWithinLimit(this[stream], data, this.#maxBytes - byteLength(other));
    this[stream] = appended.value;
    this.droppedBytes += appended.droppedBytes;
    this.#sink?.({ stream, data });
  }
}

type Target =
  | { readonly kind: "terminal"; readonly stream: ShellOutputStream }
  | { readonly kind: "pipe" }
  | { readonly kind: "file"; readonly path: string; readonly append: boolean; data: string };

/** Where one command's stdout and stderr go, after its redirections: the terminal, the next `|` stage, or files. */
class StepOutput {
  readonly targets: Record<ShellOutputStream, Target>;
  pipe = "";
  readonly #out: RunOutput;
  readonly #maxBytes: number;

  constructor(out: RunOutput, piped: boolean, maxBytes: number) {
    this.#out = out;
    this.#maxBytes = maxBytes;
    this.targets = {
      stdout: piped ? { kind: "pipe" } : { kind: "terminal", stream: "stdout" },
      stderr: { kind: "terminal", stream: "stderr" }
    };
  }

  write(stream: ShellOutputStream, data: string): void {
    if (!data) return;
    const target = this.targets[stream];
    if (target.kind === "terminal") {
      this.#out.emit(target.stream, data);
      return;
    }
    const appended = appendWithinLimit(target.kind === "pipe" ? this.pipe : target.data, data, this.#maxBytes);
    this.#out.droppedBytes += appended.droppedBytes;
    if (target.kind === "pipe") this.pipe = appended.value;
    else target.data = appended.value;
  }

  files(): Extract<Target, { kind: "file" }>[] {
    const files = new Set<Extract<Target, { kind: "file" }>>();
    for (const target of Object.values(this.targets)) if (target.kind === "file") files.add(target);
    return [...files];
  }
}

export class ShellRuntime implements ExecState {
  cwd: string;
  filesystemRoot: string | null;
  env: RuntimeEnv;
  files: Map<string, string>;
  registry: ShellCommandRegistry;
  maxOutputBytes: number;
  onFileWrite: ((path: string, data: string) => void) | null;
  /** `$?`: the exit code of the last foreground command. */
  lastExitCode = 0;
  readonly #readFile: ((path: string) => string | undefined) | null;
  readonly #jobs: Job[] = [];
  #nextPid = FIRST_JOB_PID;
  #lastBackgroundPid: number | undefined;

  constructor(options: ShellRuntimeOptions = {}) {
    this.cwd = options.cwd || "/workspace";
    this.filesystemRoot = options.filesystemRoot || null;
    this.env = { PATH: "/workspace/node_modules/.bin:/bin", ...(options.env || {}) };
    this.files = new Map(Object.entries(options.files || {}));
    this.registry = createCommandRegistry(options.commands || {});
    this.onFileWrite = options.onFileWrite || null;
    this.#readFile = options.readFile || null;
    this.maxOutputBytes = positiveLimit(options.maxOutputBytes, 1024 * 1024, "maxOutputBytes");
  }

  async run(commandLine: string, options: ShellRunOptions = {}): Promise<ShellRunResult> {
    const lists = parseCommandLine(commandLine);
    const out = new RunOutput(this.maxOutputBytes, options.onOutput);
    let exitCode = 0;
    for (const list of lists) {
      if (options.signal?.aborted) return this.#cancelled(out, options.signal.reason);
      if (list.background) {
        exitCode = this.#startJob(list, options, out);
        continue;
      }
      exitCode = await this.#runList(list.steps, this, options, out);
      if (options.signal?.aborted) return this.#cancelled(out, options.signal.reason);
    }
    return {
      stdout: out.stdout,
      stderr: out.stderr,
      exitCode,
      files: Object.fromEntries(this.files),
      ...(out.droppedBytes > 0 ? { outputTruncatedBytes: out.droppedBytes } : {})
    };
  }

  /** Background jobs (`cmd &`) not yet reported as finished. */
  listJobs(): ShellJobSnapshot[] {
    return this.#jobs.map((job) => ({
      id: job.id,
      pid: job.pid,
      command: job.command,
      state: job.state,
      exitCode: job.exitCode
    }));
  }

  /** Signals every running background job, as closing the terminal does; returns how many there were. */
  killJobs(signal: Signal = "SIGTERM"): number {
    const running = this.#jobs.filter((job) => job.state === "running");
    for (const job of running) job.controller.abort(signal);
    return running.length;
  }

  #cancelled(out: RunOutput, reason: unknown): ShellRunResult {
    const signal = signalOf(reason);
    let stderr = out.stderr;
    let dropped = out.droppedBytes;
    if (!stderr) {
      const bounded = appendWithinLimit("", `${signal.toLowerCase()}\n`, this.maxOutputBytes - byteLength(out.stdout));
      stderr = bounded.value;
      dropped += bounded.droppedBytes;
    }
    return {
      stdout: out.stdout,
      stderr,
      exitCode: signalExitCode(signal),
      files: Object.fromEntries(this.files),
      ...(dropped > 0 ? { outputTruncatedBytes: dropped } : {})
    };
  }

  /** Runs one and-or chain of pipelines and returns its exit code. */
  async #runList(
    steps: readonly CommandStep[],
    state: ExecState,
    options: ShellRunOptions,
    out: RunOutput
  ): Promise<number> {
    let exitCode = 0;
    let stdin = "";
    let skipPipeTail = false;
    for (let index = 0; index < steps.length; index += 1) {
      if (options.signal?.aborted) return exitCode;
      const step = steps[index] as CommandStep;
      const piped = steps[index + 1]?.op === "|";
      const action = nextShellAction(step.op, exitCode, skipPipeTail);
      if (action.kind === "skip") {
        stdin = "";
        skipPipeTail = action.skipPipeTail;
        continue;
      }
      skipPipeTail = false;
      const result = await this.#runStep(step, stdin, piped, state, options, out);
      exitCode = result.exitCode;
      state.lastExitCode = exitCode;
      stdin = piped ? result.pipe : "";
    }
    return exitCode;
  }

  /**
   * Runs `$(...)` parts first, then the command. Without substitutions nothing is awaited before
   * the command starts, so input and signals sent right after `run()` reach it.
   */
  #runStep(
    step: CommandStep,
    stdin: string,
    piped: boolean,
    state: ExecState,
    options: ShellRunOptions,
    out: RunOutput
  ): Promise<{ exitCode: number; pipe: string }> {
    const parts = commandParts(step);
    if (parts.length === 0) return this.#execute(step, stdin, piped, state, options, out, new Map());
    return (async () => {
      const values = new Map<WordPart, string>();
      for (const part of parts) values.set(part, await this.#substitute(part.source, state, options, out));
      return this.#execute(step, stdin, piped, state, options, out, values);
    })();
  }

  async #execute(
    step: CommandStep,
    stdin: string,
    piped: boolean,
    state: ExecState,
    options: ShellRunOptions,
    out: RunOutput,
    values: ReadonlyMap<WordPart, string>
  ): Promise<{ exitCode: number; pipe: string }> {
    const io = new StepOutput(out, piped, this.maxOutputBytes);
    const assignments: Array<[string, Word]> = [];
    let first = 0;
    for (; first < step.words.length; first += 1) {
      const assignment = splitAssignment(step.words[first] as Word);
      if (!assignment) break;
      assignments.push(assignment);
    }
    const argv: string[] = [];
    for (const word of step.words.slice(first)) argv.push(...this.#expand(word, state, values));
    const assigned: RuntimeEnv = {};
    for (const [name, word] of assignments) assigned[name] = this.#expand(word, state, values, false).join("");

    let input = stdin;
    try {
      for (const redirection of step.redirections) {
        const text = this.#redirect(redirection, io, state, values);
        if (text !== undefined) input = text;
      }
    } catch (error) {
      if (!(error instanceof RedirectError)) throw error;
      out.emit("stderr", `sh: ${error.message}\n`);
      return { exitCode: 1, pipe: "" };
    }

    if (argv.length === 0) {
      Object.assign(state.env, assigned);
      this.#flushFiles(io);
      return { exitCode: 0, pipe: io.pipe };
    }
    const commandState: ExecState =
      assignments.length > 0
        ? { cwd: state.cwd, env: { ...state.env, ...assigned }, lastExitCode: state.lastExitCode }
        : state;
    const streamed = { stdout: false, stderr: false };
    const sink: ShellOutputSink = (chunk) => {
      streamed[chunk.stream] = true;
      io.write(chunk.stream, chunk.data);
    };
    let result: ShellCommandResult;
    try {
      result = await this.#runCommand(argv, input, commandState, { ...options, onOutput: sink });
    } catch (error) {
      if ((error as { code?: unknown })?.code !== 127) throw error;
      result = { stdout: "", stderr: `sh: ${argv[0]}: command not found\n`, exitCode: 127 };
    }
    if (!streamed.stdout) io.write("stdout", result.stdout || "");
    if (!streamed.stderr) io.write("stderr", result.stderr || "");
    out.droppedBytes += result.outputTruncatedBytes || 0;
    this.#flushFiles(io);
    return { exitCode: result.exitCode, pipe: io.pipe };
  }

  /** Applies one redirection; returns the command's new stdin for `<`, `<<` and `<<<`. */
  #redirect(
    redirection: Redirection,
    io: StepOutput,
    state: ExecState,
    values: ReadonlyMap<WordPart, string>
  ): string | undefined {
    switch (redirection.kind) {
      case "dup":
        io.targets[redirection.fd === 1 ? "stdout" : "stderr"] = io.targets[redirection.to === 1 ? "stdout" : "stderr"];
        return undefined;
      case "heredoc":
        return this.#expand(redirection.body, state, values, false).join("");
      case "herestring":
        return `${this.#expand(redirection.target, state, values, false).join("")}\n`;
      case "both":
      case "file": {
        const name = this.#expand(redirection.target, state, values, false).join("");
        if (!name) throw new RedirectError("ambiguous redirect");
        const path = this.#checkedPath(name, state);
        if (redirection.kind === "file" && redirection.op === "<") {
          const text = this.#read(path);
          if (text === undefined) throw new RedirectError(`${name}: No such file or directory`);
          return text;
        }
        const target: Target = { kind: "file", path, append: redirection.op === ">>", data: "" };
        if (redirection.kind === "both" || redirection.fd === 1) io.targets.stdout = target;
        if (redirection.kind === "both" || redirection.fd === 2) io.targets.stderr = target;
        return undefined;
      }
    }
  }

  #checkedPath(name: string, state: ExecState): string {
    const path = normalizePath(name, state.cwd);
    if (this.filesystemRoot && path !== this.filesystemRoot && !path.startsWith(`${this.filesystemRoot}/`)) {
      throw new RedirectError(`${name}: Permission denied`);
    }
    return path;
  }

  #read(path: string): string | undefined {
    return this.#readFile ? this.#readFile(path) : this.files.get(path);
  }

  #flushFiles(io: StepOutput): void {
    for (const file of io.files()) {
      const data = file.append ? (this.#read(file.path) ?? "") + file.data : file.data;
      this.files.set(file.path, data);
      this.onFileWrite?.(file.path, data);
    }
  }

  /** A word's fields: unquoted `$NAME` and `$(...)` results split on blanks; `split` false keeps one string. */
  #expand(word: Word, state: ExecState, values: ReadonlyMap<WordPart, string>, split = true): string[] {
    const fields: string[] = [];
    let current = "";
    let present = false;
    const add = (value: string, quoted: boolean): void => {
      if (quoted || !split) {
        current += value;
        present = true;
        return;
      }
      value.split(/[ \t\n]+/).forEach((piece, index) => {
        if (index > 0) {
          if (present) fields.push(current);
          current = "";
          present = false;
        }
        current += piece;
        if (piece !== "") present = true;
      });
    };
    for (const part of word) {
      switch (part.kind) {
        case "text":
          current += part.text;
          if (part.text !== "" || part.quoted) present = true;
          break;
        case "tilde":
          current += state.env.HOME || this.filesystemRoot || "/workspace";
          present = true;
          break;
        case "param":
          add(this.#parameter(part.name, state), part.quoted);
          break;
        case "command":
          add(values.get(part) ?? "", part.quoted);
          break;
      }
    }
    if (present) fields.push(current);
    return split ? fields : [fields.join("")];
  }

  #parameter(name: string, state: ExecState): string {
    if (name === "?") return String(state.lastExitCode);
    if (name === "$") return String(SHELL_PID);
    if (name === "!") return this.#lastBackgroundPid === undefined ? "" : String(this.#lastBackgroundPid);
    if (name === "#") return "0";
    if (/^[0-9]$/.test(name)) return name === "0" ? "sh" : "";
    return state.env[name] ?? "";
  }

  /** `$(...)` and backquotes: runs the source in a copy of the state and returns its stdout without trailing newlines. */
  async #substitute(source: string, state: ExecState, options: ShellRunOptions, out: RunOutput): Promise<string> {
    const subshell: ExecState = { cwd: state.cwd, env: { ...state.env }, lastExitCode: state.lastExitCode };
    const captured = new RunOutput(this.maxOutputBytes, (chunk) => {
      if (chunk.stream === "stderr") out.emit("stderr", chunk.data);
    });
    const nested: ShellRunOptions = {};
    if (options.signal) nested.signal = options.signal;
    if (options.history) nested.history = options.history;
    for (const list of parseCommandLine(source)) {
      if (options.signal?.aborted) break;
      await this.#runList(list.steps, subshell, nested, captured);
    }
    return captured.stdout.replace(/\n+$/, "");
  }

  async #runCommand(
    argv: string[],
    stdin: string,
    state: ExecState,
    options: ShellRunOptions
  ): Promise<ShellCommandResult> {
    if (argv[0] === "sh" && argv[1] === "-c") {
      return this.run(argv.slice(2).join(" "), nestedShellOptions(options));
    }
    const name = argv[0];
    if (!name) throw new Error("missing command");
    const builtin = this.#builtin(argv, state, options);
    if (builtin) return builtin;
    const command = this.resolveExecutable(name, state);
    return command({
      argv,
      cwd: state.cwd,
      env: state.env,
      stdin,
      files: this.files,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onOutput ? { output: options.onOutput } : {}),
      ...(options.terminal ? { terminal: options.terminal } : {})
    });
  }

  #builtin(
    argv: string[],
    state: ExecState,
    options: ShellRunOptions
  ): ShellCommandResult | Promise<ShellCommandResult> | null {
    const [name, ...args] = argv;
    switch (name) {
      case "cd":
        return this.#cd(argv, state);
      case "export":
        for (const assignment of args) {
          const index = assignment.indexOf("=");
          if (index === 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(index < 0 ? assignment : assignment.slice(0, index))) {
            return failed(argv, `export: invalid assignment: ${assignment}\n`, 2);
          }
          if (index > 0) state.env[assignment.slice(0, index)] = assignment.slice(index + 1);
        }
        return done(argv);
      case "unset":
        for (const variable of args) delete state.env[variable];
        return done(argv);
      case "history":
        return history(argv, options.history ?? []);
      case "jobs":
        return this.#jobsBuiltin(argv);
      case "fg":
        return this.#fg(argv, options);
      case "bg":
        return this.#bg(argv);
      case "kill":
        return this.#kill(argv);
      case "wait":
        return this.#wait(argv, options);
      default:
        return null;
    }
  }

  #cd(argv: string[], state: ExecState): ShellCommandResult {
    const target = normalizePath(argv[1] || state.env.HOME || "/workspace", state.cwd);
    if (this.filesystemRoot && target !== this.filesystemRoot && !target.startsWith(`${this.filesystemRoot}/`)) {
      return failed(argv, `cd: ${argv[1] || target}: Permission denied\n`);
    }
    if (
      this.files.size > 0 &&
      !this.files.has(target) &&
      ![...this.files.keys()].some((path) => path.startsWith(`${target}/`))
    ) {
      return failed(argv, `cd: ${argv[1] || target}: No such file or directory\n`);
    }
    state.cwd = target;
    state.env.PWD = target;
    return done(argv);
  }

  #startJob(list: CommandList, options: ShellRunOptions, out: RunOutput): number {
    const id = this.#jobs.reduce((max, job) => Math.max(max, job.id), 0) + 1;
    const pid = this.#nextPid;
    this.#nextPid += 1;
    const controller = new AbortController();
    // A job runs in a copy of the shell, as `cmd &` runs in a subshell: its cd and export stay its own.
    const state: ExecState = { cwd: this.cwd, env: { ...this.env }, lastExitCode: this.lastExitCode };
    const sink = options.onBackgroundOutput;
    const jobOut = new RunOutput(this.maxOutputBytes, sink);
    const jobOptions: ShellRunOptions = { signal: controller.signal };
    if (options.history) jobOptions.history = options.history;
    if (sink) jobOptions.onBackgroundOutput = sink;
    const job: Job = {
      id,
      pid,
      command: list.text,
      controller,
      state: "running",
      exitCode: null,
      notify: true,
      done: Promise.resolve(0)
    };
    job.done = this.#runList(list.steps, state, jobOptions, jobOut)
      .catch((error: unknown) => {
        jobOut.emit("stderr", `${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
      })
      .then((code) => {
        const exitCode = controller.signal.aborted ? signalExitCode(signalOf(controller.signal.reason)) : code;
        job.state = "done";
        job.exitCode = exitCode;
        if (job.notify) {
          sink?.({ stream: "stderr", data: `[${id}]+  ${endLabel(exitCode, controller.signal)}  ${job.command}\n` });
          this.#forget(job);
        }
        return exitCode;
      });
    this.#jobs.push(job);
    this.#lastBackgroundPid = pid;
    out.emit("stderr", `[${id}] ${pid}\n`);
    return 0;
  }

  #forget(job: Job): void {
    const index = this.#jobs.indexOf(job);
    if (index >= 0) this.#jobs.splice(index, 1);
  }

  /** `%1`, `%%`, `%+`, `%-`, `%name`, `%?text`, or a job's pid; the current job when absent. */
  #findJob(spec: string | undefined): Job | undefined {
    if (spec === undefined || spec === "%" || spec === "%%" || spec === "%+") return this.#jobs.at(-1);
    if (spec === "%-") return this.#jobs.at(-2);
    if (!spec.startsWith("%"))
      return /^\d+$/.test(spec) ? this.#jobs.find((job) => job.pid === Number(spec)) : undefined;
    const text = spec.slice(1);
    if (/^\d+$/.test(text)) return this.#jobs.find((job) => job.id === Number(text));
    if (text.startsWith("?")) return this.#jobs.find((job) => job.command.includes(text.slice(1)));
    return this.#jobs.find((job) => job.command.startsWith(text));
  }

  #jobsBuiltin(argv: string[]): ShellCommandResult {
    const flags = argv.slice(1);
    const last = this.#jobs.at(-1);
    const previous = this.#jobs.at(-2);
    let stdout = "";
    for (const job of this.#jobs) {
      if (flags.includes("-p")) {
        stdout += `${job.pid}\n`;
        continue;
      }
      const mark = job === last ? "+" : job === previous ? "-" : " ";
      const pid = flags.includes("-l") ? ` ${job.pid}` : "";
      const label = job.state === "running" ? "Running" : endLabel(job.exitCode ?? 0, job.controller.signal);
      stdout += `[${job.id}]${mark}${pid}  ${label.padEnd(24)}${job.command}${job.state === "running" ? " &" : ""}\n`;
    }
    for (const job of [...this.#jobs]) if (job.state === "done") this.#forget(job);
    return { stdout, stderr: "", exitCode: 0, argv };
  }

  async #fg(argv: string[], options: ShellRunOptions): Promise<ShellCommandResult> {
    const job = this.#findJob(argv[1]);
    if (!job) return failed(argv, `fg: ${argv[1] ?? "current"}: no such job\n`);
    job.notify = false;
    options.onOutput?.({ stream: "stdout", data: `${job.command}\n` });
    // ^C while `fg` waits reaches the job, as the terminal's foreground process group.
    const forward = (): void => job.controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", forward, { once: true });
    try {
      const exitCode = await job.done;
      this.#forget(job);
      return { stdout: "", stderr: "", exitCode, argv };
    } finally {
      options.signal?.removeEventListener("abort", forward);
    }
  }

  #bg(argv: string[]): ShellCommandResult {
    const job = this.#findJob(argv[1]);
    if (!job) return failed(argv, `bg: ${argv[1] ?? "current"}: no such job\n`);
    // A job here never stops (there is no ^Z), so every job is already running in the background.
    return { stdout: "", stderr: `bg: job ${job.id} already in background\n`, exitCode: 0, argv };
  }

  #kill(argv: string[]): ShellCommandResult {
    const args = argv.slice(1);
    let signal: Signal = "SIGTERM";
    if (args[0] === "-s") {
      args.shift();
      const parsed = parseSignal(args.shift() ?? "");
      if (!parsed) return failed(argv, "kill: invalid signal\n", 2);
      signal = parsed;
    } else if (args[0]?.startsWith("-") && args[0] !== "-l") {
      const parsed = parseSignal((args.shift() as string).slice(1));
      if (!parsed) return failed(argv, "kill: invalid signal; this shell sends INT, TERM and KILL\n", 2);
      signal = parsed;
    }
    if (args[0] === "-l") return { stdout: "INT TERM KILL\n", stderr: "", exitCode: 0, argv };
    if (args.length === 0) return failed(argv, "kill: usage: kill [-s sigspec | -sigspec] %job | pid\n", 2);
    let stderr = "";
    for (const spec of args) {
      const job = this.#findJob(spec);
      if (!job || job.state !== "running") {
        stderr += spec.startsWith("%") ? `kill: ${spec}: no such job\n` : `kill: (${spec}) - No such process\n`;
        continue;
      }
      job.controller.abort(signal);
    }
    return { stdout: "", stderr, exitCode: stderr ? 1 : 0, argv };
  }

  async #wait(argv: string[], options: ShellRunOptions): Promise<ShellCommandResult> {
    const specs = argv.slice(1);
    const jobs = specs.length === 0 ? [...this.#jobs] : specs.map((spec) => this.#findJob(spec));
    let exitCode = 0;
    for (const job of jobs) {
      if (!job) {
        exitCode = 127;
        continue;
      }
      job.notify = false;
      const interrupted = new Promise<null>((resolve) => {
        if (options.signal?.aborted) resolve(null);
        options.signal?.addEventListener("abort", () => resolve(null), { once: true });
      });
      const code = await Promise.race([job.done, interrupted]);
      if (code === null) {
        job.notify = true;
        return { stdout: "", stderr: "", exitCode: 130, argv };
      }
      this.#forget(job);
      exitCode = code;
    }
    return { stdout: "", stderr: "", exitCode, argv };
  }

  resolveExecutable(name: string, state: ExecState = this): ShellCommand {
    const filePath = this.resolveFileExecutable(name, state);
    if (filePath) {
      const source = this.files.get(filePath);
      if (source === undefined) throw new Error(`missing executable source: ${filePath}`);
      const shebang = shebangCommand(source);
      if (isNodeShebang(shebang)) {
        return ({ argv }) => ({
          stdout: source.includes("console.log")
            ? `${source.match(/console\.log\(["']([^"']+)["']\)/)?.[1] || ""}\n`
            : "",
          stderr: "",
          exitCode: 0,
          argv
        });
      }
    }
    return this.registry.resolve(name, state.env, state.cwd);
  }

  resolveFileExecutable(name: string, state: ExecState = this): string | null {
    const direct = resolvePath(name, state.cwd);
    if (this.files.has(direct)) return direct;
    for (const dir of (state.env.PATH || "").split(":").filter(Boolean)) {
      const candidate = dir.startsWith("/") ? `${dir}/${name}` : `${state.cwd}/${dir}/${name}`;
      if (this.files.has(candidate)) return candidate;
    }
    return null;
  }
}

function isNodeShebang(shebang: string[] | null): boolean {
  if (!shebang) return false;
  if (shebang[0]?.endsWith("node")) return true;
  return Boolean(shebang[0]?.endsWith("env") && shebang[1] === "node");
}

export function createShellRuntime(options: ShellRuntimeOptions = {}): ShellRuntime {
  return new ShellRuntime(options);
}

/** The step's `$(...)` and backquote parts, in the order sh expands them: words, then redirections. */
function commandParts(step: CommandStep): Extract<WordPart, { kind: "command" }>[] {
  const words = [...step.words];
  for (const redirection of step.redirections) {
    if (redirection.kind === "heredoc") words.push(redirection.body);
    else if (redirection.kind !== "dup") words.push(redirection.target);
  }
  return words.flatMap((word) =>
    word.filter((part): part is Extract<WordPart, { kind: "command" }> => part.kind === "command")
  );
}

/** `NAME=value` at the start of a command: the name and the value's word. */
function splitAssignment(word: Word): [string, Word] | null {
  const [first, ...rest] = word;
  if (first?.kind !== "text" || first.quoted) return null;
  const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(first.text);
  if (!match) return null;
  const value = first.text.slice(match[0].length);
  return [match[1] as string, value ? [{ kind: "text", text: value, quoted: true }, ...rest] : rest];
}

function history(argv: string[], entries: readonly string[]): ShellCommandResult {
  const arg = argv[1];
  if (arg === "-c") return done(argv);
  if (arg !== undefined && !/^\d+$/.test(arg)) return failed(argv, `history: ${arg}: numeric argument required\n`, 2);
  const from = arg === undefined ? 0 : Math.max(0, entries.length - Number(arg));
  const stdout = entries
    .slice(from)
    .map((entry, index) => `${String(from + index + 1).padStart(5)}  ${entry}\n`)
    .join("");
  return { stdout, stderr: "", exitCode: 0, argv };
}

function parseSignal(text: string): Signal | null {
  const name = text.toUpperCase().replace(/^SIG/, "");
  if (name === "INT" || name === "2") return "SIGINT";
  if (name === "TERM" || name === "15") return "SIGTERM";
  if (name === "KILL" || name === "9") return "SIGKILL";
  return null;
}

function signalOf(reason: unknown): Signal {
  return reason === "SIGTERM" || reason === "SIGKILL" ? reason : "SIGINT";
}

function signalExitCode(signal: Signal): number {
  return signal === "SIGTERM" ? 143 : signal === "SIGKILL" ? 137 : 130;
}

/** How `jobs` and the end-of-job notice describe a finished job, in bash's words. */
function endLabel(exitCode: number, signal: AbortSignal): string {
  if (signal.aborted) {
    const name = signalOf(signal.reason);
    return name === "SIGKILL" ? "Killed" : name === "SIGTERM" ? "Terminated" : "Interrupt";
  }
  return exitCode === 0 ? "Done" : `Exit ${exitCode}`;
}

function done(argv: string[]): ShellCommandResult {
  return { stdout: "", stderr: "", exitCode: 0, argv };
}

function failed(argv: string[], stderr: string, exitCode = 1): ShellCommandResult {
  return { stdout: "", stderr, exitCode, argv };
}

function appendWithinLimit(current: string, next: string, maxBytes: number): { value: string; droppedBytes: number } {
  const available = Math.max(0, maxBytes - byteLength(current));
  const encoded = new TextEncoder().encode(next);
  if (encoded.byteLength <= available) return { value: current + next, droppedBytes: 0 };
  const retained = new TextDecoder().decode(encoded.slice(0, available));
  return { value: current + retained, droppedBytes: encoded.byteLength - byteLength(retained) };
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function positiveLimit(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1) throw new RangeError(`${name} must be a positive safe integer`);
  return resolved;
}

function nestedShellOptions(options: ShellRunOptions): ShellRunOptions {
  const nested: ShellRunOptions = {};
  if (options.signal) nested.signal = options.signal;
  if (options.onOutput) nested.onOutput = options.onOutput;
  if (options.terminal) nested.terminal = options.terminal;
  if (options.onBackgroundOutput) nested.onBackgroundOutput = options.onBackgroundOutput;
  if (options.history) nested.history = options.history;
  return nested;
}

function normalizePath(path: string, cwd: string): string {
  const parts = (path.startsWith("/") ? path : `${cwd}/${path}`).split("/");
  const normalized: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") normalized.pop();
    else normalized.push(part);
  }
  return `/${normalized.join("/")}`;
}

function resolvePath(path: string, cwd: string): string {
  return path.startsWith("/") ? path : `${cwd}/${path}`;
}
