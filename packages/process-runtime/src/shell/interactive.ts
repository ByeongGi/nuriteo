/**
 * The interactive shell on a terminal: it owns the terminal's foreground process group, reads
 * lines with the raw-mode editor, and runs each pipeline as a job in its own process group so
 * ^C, ^Z, `fg` and `bg` work. The shell leads its session; its own group is therefore orphaned
 * (its parent is outside the session), so the kernel discards ^Z sent to it, as Linux does, while
 * its jobs' groups (whose parent, the shell, is in the session) can be stopped.
 */
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { Termios, waitStatus, Winsize } from "../../../protocol/src/sys/index.ts";
import type { Sys } from "../../../protocol/src/sys/index.ts";
import { LineEditor } from "./editor.ts";
import type { Completion } from "./editor.ts";
import { Incomplete, Parser, ShellSyntaxError, expansionWord } from "./parser.ts";
import { Killed } from "../runner.ts";
import { ExitSignal, Interrupt, ShellFatal, signalText, writeAll } from "./shell.ts";
import type { JobControl, Shell } from "./shell.ts";

const { at: AT, fcntl: F, open: O, signal: SIG, termios: T, wait: W } = SYSCALL_FLAGS;
/** Where the interactive shell keeps its own handle on the terminal, above the fds redirections save to. */
const TERMINAL_FD_MIN = 255;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const HISTORY_LIMIT = 1000;

type JobState = "running" | "stopped" | "done";

type Job = {
  readonly id: number;
  readonly pgid: number;
  readonly pids: readonly number[];
  readonly text: string;
  state: JobState;
  /** Per process: undefined while it runs, else its decoded end (exit code or 128+signal). */
  readonly ends: Map<number, number | "stopped">;
  /** Per process that a signal killed: the signal, which `ends` cannot tell from an exit with 128+N. */
  readonly killedBy: Map<number, number>;
  /** The terminal modes the job had when it stopped, given back on `fg`. */
  modes: Uint8Array | undefined;
  /** The job was reported to the user as finished or stopped already. */
  notified: boolean;
};

function pgidBytes(pgid: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setInt32(0, pgid, true);
  return bytes;
}

function errno(error: unknown): number | undefined {
  return error instanceof SyscallError ? error.errno : undefined;
}

/** The job table and the terminal hand-over around each foreground job. */
export class Jobs implements JobControl {
  readonly #shell: Shell;
  readonly #sys: Sys;
  readonly #tty: number;
  readonly #jobs: Job[] = [];
  #nextId = 1;
  /** The shell's own terminal modes, put back whenever it takes the terminal again. */
  shellModes: Uint8Array;

  constructor(shell: Shell, tty: number) {
    this.#shell = shell;
    this.#sys = shell.sys;
    this.#tty = tty;
    this.shellModes = this.#sys.ioctl(tty, "TCGETS").slice();
  }

  get stopped(): boolean {
    return this.#jobs.some((job) => job.state === "stopped");
  }

  #give(pgid: number): void {
    try {
      this.#sys.ioctl(this.#tty, "TIOCSPGRP", pgidBytes(pgid));
    } catch (error) {
      if (errno(error) === undefined) throw error;
    }
  }

  /**
   * Takes the terminal back after a foreground job, as bash's `wait_for` does: a job that ended
   * normally leaves its modes as the shell's (so `stty tostop` sticks); one that stopped keeps its
   * modes for `fg`, and after a stop or a signal death the shell's own modes come back.
   */
  #takeBack(job: Job | undefined, normal: boolean): void {
    this.#give(this.#sys.getpgid(0));
    const current = this.#sys.ioctl(this.#tty, "TCGETS").slice();
    if (job !== undefined) job.modes = current;
    if (normal) this.shellModes = current;
    else this.#sys.ioctl(this.#tty, "TCSETSW", this.shellModes);
  }

  #create(pids: readonly number[], text: string): Job {
    const job: Job = {
      id: this.#nextId,
      pgid: pids[0] as number,
      pids,
      text,
      state: "running",
      ends: new Map(),
      killedBy: new Map(),
      modes: undefined,
      notified: false
    };
    this.#nextId += 1;
    this.#jobs.push(job);
    return job;
  }

  async foreground(pids: readonly number[], text: string): Promise<number> {
    if (pids.length === 0) return 0;
    return this.#waitFor(this.#create(pids, text));
  }

  started(pids: readonly number[], text: string): void {
    const job = this.#create(pids, text);
    this.#shell.writeErr(`[${job.id}] ${pids.at(-1) ?? job.pgid}\n`);
  }

  resetSignal(signal: number): void {
    const handled: readonly number[] = [
      SIG.SIGINT,
      SIG.SIGQUIT,
      SIG.SIGTERM,
      SIG.SIGTSTP,
      SIG.SIGTTIN,
      SIG.SIGTTOU,
      SIG.SIGWINCH,
      SIG.SIGHUP
    ];
    if (handled.includes(signal)) installSignals(this.#shell, this, undefined);
    else this.#shell.context.signals.reset(signal);
  }

  /** Hands the terminal to `job`, waits until every process ended or stopped, and takes it back. */
  async #waitFor(job: Job): Promise<number> {
    this.#continued(job);
    this.#give(job.pgid);
    for (;;) {
      if (job.pids.every((pid) => job.ends.get(pid) !== undefined)) break;
      let reaped: { pid: number; wstatus: number | null };
      try {
        reaped = this.#sys.wait4(-job.pgid, W.WUNTRACED);
      } catch (error) {
        if (errno(error) === ERRNO.EINTR) continue;
        if (errno(error) === ERRNO.ECHILD) {
          for (const pid of job.pids) if (job.ends.get(pid) === undefined) job.ends.set(pid, 127);
          break;
        }
        throw error;
      }
      if (reaped.wstatus === null) continue;
      const status = waitStatus(reaped.wstatus);
      if (status.kind === "stopped") {
        // A child can touch the terminal before it was handed over; that stop is not the user's.
        if (status.signal === SIG.SIGTTIN || status.signal === SIG.SIGTTOU) {
          this.#give(job.pgid);
          this.#sys.kill(-job.pgid, SIG.SIGCONT);
          continue;
        }
        job.ends.set(reaped.pid, "stopped");
        continue;
      }
      if (status.kind === "continued") continue;
      job.ends.set(reaped.pid, status.kind === "exited" ? status.code : 128 + status.signal);
      if (status.kind === "signaled") job.killedBy.set(reaped.pid, status.signal);
    }
    const stopped = job.pids.some((pid) => job.ends.get(pid) === "stopped");
    this.#takeBack(stopped ? job : undefined, !stopped && job.killedBy.size === 0);
    if (stopped) {
      job.state = "stopped";
      job.notified = true;
      for (const pid of job.pids) if (job.ends.get(pid) === "stopped") job.ends.delete(pid);
      this.#shell.writeErr(`\n[${job.id}]+  Stopped                 ${job.text}\n`);
      return 128 + SIG.SIGTSTP;
    }
    this.#remove(job);
    const statuses = job.pids.map((pid) => job.ends.get(pid) as number);
    const last = statuses.at(-1) ?? 0;
    // bash ends the line after ^C only when SIGINT killed the job, not when it caught it and exited 130.
    const signal = job.killedBy.get(job.pids.at(-1) as number);
    if (signal === SIG.SIGINT) this.#shell.writeErr("\n");
    else this.#shell.reportSignal(signal);
    if (this.#shell.options.pipefail) return [...statuses].reverse().find((status) => status !== 0) ?? 0;
    return last;
  }

  /** Forgets recorded stops: the job is about to be continued. */
  #continued(job: Job): void {
    for (const pid of job.pids) if (job.ends.get(pid) === "stopped") job.ends.delete(pid);
  }

  #remove(job: Job): void {
    const at = this.#jobs.indexOf(job);
    if (at !== -1) this.#jobs.splice(at, 1);
    if (this.#jobs.length === 0) this.#nextId = 1;
  }

  /** Collects state changes of background jobs without blocking, and reports them as a shell does before a prompt. */
  reap(): void {
    for (;;) {
      let reaped: { pid: number; wstatus: number | null };
      try {
        reaped = this.#sys.wait4(-1, W.WNOHANG | W.WUNTRACED | W.WCONTINUED);
      } catch (error) {
        if (errno(error) === ERRNO.ECHILD || errno(error) === ERRNO.EINTR) break;
        throw error;
      }
      if (reaped.pid === 0 || reaped.wstatus === null) break;
      this.#shell.children.delete(reaped.pid);
      const job = this.#jobs.find((candidate) => candidate.pids.includes(reaped.pid));
      if (job === undefined) continue;
      const status = waitStatus(reaped.wstatus);
      if (status.kind === "stopped") {
        job.ends.set(reaped.pid, "stopped");
        if (job.state !== "stopped") {
          job.state = "stopped";
          job.notified = false;
        }
      } else if (status.kind === "continued") {
        job.ends.delete(reaped.pid);
        job.state = "running";
      } else {
        job.ends.set(reaped.pid, status.kind === "exited" ? status.code : 128 + status.signal);
        if (status.kind === "signaled") job.killedBy.set(reaped.pid, status.signal);
      }
      if (job.pids.every((pid) => typeof job.ends.get(pid) === "number")) {
        job.state = "done";
        job.notified = false;
      }
    }
    for (const job of [...this.#jobs]) {
      if (job.notified) continue;
      if (job.state === "done") {
        const lastPid = job.pids.at(-1) as number;
        const last = job.ends.get(lastPid) as number;
        const signal = job.killedBy.get(lastPid);
        // bash: "Done", "Exit N", or the signal's text ("Terminated", "Killed", ...).
        const word =
          signal !== undefined ? (signalText(signal) ?? `Signal ${signal}`) : last === 0 ? "Done" : `Exit ${last}`;
        this.#shell.writeErr(`[${job.id}]${this.#mark(job)}  ${word.padEnd(24)}${job.text}\n`);
        this.#remove(job);
      } else if (job.state === "stopped") {
        this.#shell.writeErr(`[${job.id}]${this.#mark(job)}  ${"Stopped".padEnd(24)}${job.text}\n`);
        job.notified = true;
      }
    }
  }

  #mark(job: Job): string {
    const last = this.#jobs.at(-1);
    const previous = this.#jobs.at(-2);
    return job === last ? "+" : job === previous ? "-" : " ";
  }

  #find(spec: string | undefined): Job | undefined {
    if (spec === undefined || spec === "%%" || spec === "%+" || spec === "%") return this.#jobs.at(-1);
    if (spec === "%-") return this.#jobs.at(-2);
    const text = spec.startsWith("%") ? spec.slice(1) : spec;
    if (/^\d+$/.test(text)) return this.#jobs.find((job) => job.id === Number(text));
    if (text.startsWith("?")) return this.#jobs.find((job) => job.text.includes(text.slice(1)));
    return this.#jobs.find((job) => job.text.startsWith(text));
  }

  pidOf(spec: string): number | undefined {
    const job = this.#find(spec);
    return job === undefined ? undefined : -job.pgid;
  }

  async command(name: "jobs" | "fg" | "bg", args: readonly string[]): Promise<number> {
    if (name === "jobs") {
      this.reap();
      const pidsOnly = args.includes("-p");
      const long = args.includes("-l");
      for (const job of this.#jobs) {
        if (pidsOnly) {
          this.#shell.write(1, `${job.pgid}\n`);
          continue;
        }
        const state = job.state === "running" ? "Running" : job.state === "stopped" ? "Stopped" : "Done";
        this.#shell.write(
          1,
          `[${job.id}]${this.#mark(job)}  ${long ? `${job.pgid} ` : ""}${state.padEnd(24)}${job.text}\n`
        );
      }
      return 0;
    }
    const job = this.#find(args[0]);
    if (job === undefined) {
      this.#shell.error(`${name}: No current job`);
      return 2;
    }
    if (name === "bg") {
      this.#continued(job);
      job.state = "running";
      this.#sys.kill(-job.pgid, SIG.SIGCONT);
      this.#shell.writeErr(`[${job.id}] ${job.text} &\n`);
      return 0;
    }
    this.#shell.writeErr(`${job.text}\n`);
    job.state = "running";
    if (job.modes !== undefined) this.#sys.ioctl(this.#tty, "TCSETSW", job.modes);
    this.#give(job.pgid);
    this.#sys.kill(-job.pgid, SIG.SIGCONT);
    return this.#waitFor(job);
  }

  /**
   * SIGHUP, as bash 5.2 takes it: at the prompt every job gets SIGHUP (and SIGCONT when stopped);
   * while a command runs, running jobs are left alone and the kernel hangs up the foreground
   * group when the shell exits. Either way stopped jobs then get SIGTERM and SIGCONT, as bash's
   * `terminate_stopped_jobs` does on exit.
   */
  hangup(): void {
    const kill = (job: Job, signal: number): void => {
      try {
        this.#sys.kill(-job.pgid, signal);
      } catch (error) {
        if (errno(error) === undefined) throw error;
      }
    };
    for (const job of this.#jobs) {
      if (!this.#shell.readingCommand) break;
      kill(job, SIG.SIGHUP);
      if (job.state === "stopped") kill(job, SIG.SIGCONT);
    }
    for (const job of this.#jobs) {
      if (job.state !== "stopped") continue;
      kill(job, SIG.SIGTERM);
      kill(job, SIG.SIGCONT);
    }
  }
}

/** Thrown by the SIGHUP handler to leave the command or the line being read. */
class Hangup extends Error {
  constructor() {
    super("hangup");
  }
}

/** Raw mode for the editor: bytes as typed, no echo, no signals from ^C or ^Z, CR not turned into NL. */
function rawModes(modes: Uint8Array): Uint8Array {
  const termios = Termios.decode(modes);
  const cc = termios.c_cc.slice();
  cc[T.VMIN] = 1;
  cc[T.VTIME] = 0;
  return Termios.encode({
    ...termios,
    c_iflag: termios.c_iflag & ~(T.ICRNL | T.IXON),
    c_lflag: termios.c_lflag & ~(T.ICANON | T.ECHO | T.ISIG | T.IEXTEN),
    c_cc: cc
  });
}

/** The interactive shell's own dispositions: it survives ^C, ^Z, ^\ and stray SIGTERM, and redraws on resize. */
function installSignals(shell: Shell, jobs: Jobs | undefined, editor: LineEditor | undefined): void {
  const { signals } = shell.context;
  signals.handle(SIG.SIGINT, () => {
    shell.interrupted = true;
  });
  for (const signal of [SIG.SIGQUIT, SIG.SIGTERM, SIG.SIGTSTP, SIG.SIGTTIN, SIG.SIGTTOU]) signals.ignore(signal);
  signals.handle(
    SIG.SIGWINCH,
    () => {
      updateSize(shell);
      editor?.resized();
    },
    { restart: true }
  );
  // The hangup unwinds whatever the shell was doing; the loop then runs the EXIT trap and the
  // shell dies of SIGHUP, as bash does.
  signals.handle(SIG.SIGHUP, () => {
    if (shell.hungUp) return;
    shell.hungUp = true;
    jobs?.hangup();
    throw new Hangup();
  });
}

function updateSize(shell: Shell): void {
  try {
    const size = Winsize.decode(shell.sys.ioctl(0, "TIOCGWINSZ"));
    if (size.ws_col > 0) shell.setVar("COLUMNS", String(size.ws_col));
    if (size.ws_row > 0) shell.setVar("LINES", String(size.ws_row));
  } catch (error) {
    if (errno(error) === undefined) throw error;
  }
}

/** bash-style prompt escapes (`\u \h \w \W \$ \n \e \[ \]`), then parameter expansion. */
async function expandPrompt(shell: Shell, text: string): Promise<string> {
  const home = shell.getVar("HOME");
  const pwd = shell.getVar("PWD") ?? shell.sys.getcwd(4096);
  const short =
    home !== undefined && home !== "/" && (pwd === home || pwd.startsWith(`${home}/`))
      ? `~${pwd.slice(home.length)}`
      : pwd;
  const uname = shell.sys.uname();
  const escaped = text.replace(/\\([uhHwW$neat\\[\]])/g, (_, code: string) => {
    switch (code) {
      case "u":
        return shell.getVar("USER") ?? userName(shell) ?? "user";
      case "h":
        return uname.nodename.split(".")[0] ?? uname.nodename;
      case "H":
        return uname.nodename;
      case "w":
        return short;
      case "W":
        return short === "/" ? "/" : (short.split("/").at(-1) ?? short);
      case "$":
        return shell.sys.geteuid() === 0 ? "#" : "$";
      case "n":
        return "\n";
      case "e":
        return "\x1b";
      case "a":
        return "\x07";
      case "[":
        return "\x01";
      case "]":
        return "\x02";
      default:
        return "\\";
    }
  });
  try {
    return await shell.expander.quoted(expansionWord(escaped, shell.bash));
  } catch (error) {
    if (error instanceof ShellSyntaxError || error instanceof ShellFatal) return escaped;
    throw error;
  }
}

function userName(shell: Shell): string | undefined {
  try {
    const { buf } = shell.sys.nuriteo_readfile(AT.AT_FDCWD, "/etc/passwd", 0, 1 << 20);
    const uid = String(shell.sys.getuid());
    return decoder
      .decode(buf.slice())
      .split("\n")
      .map((line) => line.split(":"))
      .find((fields) => fields[2] === uid)?.[0];
  } catch (error) {
    if (errno(error) === undefined) throw error;
    return undefined;
  }
}

function listDir(sys: Sys, dir: string): { name: string; directory: boolean; executable: boolean }[] {
  let fd: number;
  try {
    fd = sys.openat(AT.AT_FDCWD, dir === "" ? "." : dir, O.O_RDONLY | O.O_DIRECTORY | O.O_CLOEXEC, 0);
  } catch (error) {
    if (errno(error) === undefined) throw error;
    return [];
  }
  const out: { name: string; directory: boolean; executable: boolean }[] = [];
  try {
    for (let batch = sys.getdents64(fd, 65_536); batch.length > 0; batch = sys.getdents64(fd, 65_536)) {
      for (const entry of batch) {
        if (entry.d_name === "." || entry.d_name === "..") continue;
        let mode = 0;
        try {
          mode = sys.newfstatat(fd, entry.d_name, 0).st_mode;
        } catch (error) {
          if (errno(error) === undefined) throw error;
        }
        out.push({
          name: entry.d_name,
          directory: (mode & 0o170000) === 0o040000,
          executable: (mode & 0o170000) === 0o100000 && (mode & 0o111) !== 0
        });
      }
    }
  } finally {
    sys.close(fd);
  }
  return out;
}

const escapeWord = (text: string): string => text.replace(/([\s'"\\$`&|;<>()*?[\]#~!{}])/g, "\\$1");

/** Subcommands offered after a package manager's name, besides the package's scripts. */
const MANAGER_COMMANDS: Readonly<Record<string, readonly string[]>> = {
  npm: ["ci", "exec", "init", "install", "ls", "run", "start", "test", "uninstall", "update"],
  pnpm: ["add", "dlx", "exec", "install", "list", "remove", "run", "update"],
  yarn: ["add", "dlx", "install", "remove", "run", "up"],
  bun: ["add", "install", "remove", "run", "x"]
};

/** The `scripts` names of ./package.json, or none when it is missing or not JSON. */
function packageScripts(shell: Shell): string[] {
  try {
    const text = decoder.decode(shell.sys.nuriteo_readfile(AT.AT_FDCWD, "package.json", 0, 1 << 20).buf.slice());
    const scripts = (JSON.parse(text) as { scripts?: unknown }).scripts;
    return scripts !== null && typeof scripts === "object" ? Object.keys(scripts) : [];
  } catch (error) {
    if (error instanceof SyntaxError || errno(error) !== undefined) return [];
    throw error;
  }
}

/**
 * The words a package manager takes where `head` ends: script names after `npm run`, and after
 * `pnpm`, `yarn` and `bun` also their own subcommands. Undefined anywhere else.
 */
function managerWords(shell: Shell, head: string): string[] | undefined {
  const match = /(?:^|[;&|(]\s*)(npm|pnpm|yarn|bun)\s+(?:(run|run-script)\s+)?$/.exec(head);
  const manager = match?.[1];
  if (manager === undefined) return undefined;
  if (match?.[2] !== undefined) return packageScripts(shell);
  if (manager === "npm") return [...(MANAGER_COMMANDS.npm ?? [])];
  return [...new Set([...packageScripts(shell), ...(MANAGER_COMMANDS[manager] ?? [])])];
}

/** Command names for the first word, package scripts after `npm run` and the like, file names otherwise. */
function completer(shell: Shell): (before: string) => Completion {
  return (before) => {
    const match = /(?:^|[^\\])((?:\\.|[^\s;&|<>()])*)$/.exec(before);
    const raw = match?.[1] ?? "";
    const word = raw.replace(/\\(.)/g, "$1");
    const head = before.slice(0, before.length - raw.length);
    const managed = word.includes("/") ? undefined : managerWords(shell, head);
    if (managed !== undefined) {
      const candidates = managed.filter((name) => name.startsWith(word)).sort();
      return {
        replace: raw.length,
        candidates: candidates.length === 1 ? [`${escapeWord(candidates[0] as string)} `] : candidates.map(escapeWord)
      };
    }
    const commandPosition = /(^|[;&|(]|&&|\|\|)\s*$/.test(head) && !word.includes("/");
    if (commandPosition) {
      const names = new Set<string>([
        ...shell.builtins.special.keys(),
        ...shell.builtins.regular.keys(),
        ...shell.state.functions.keys(),
        ...shell.state.aliases.keys()
      ]);
      for (const dir of (shell.getVar("PATH") ?? "").split(":"))
        for (const entry of listDir(shell.sys, dir)) if (entry.executable) names.add(entry.name);
      const candidates = [...names].filter((name) => name.startsWith(word)).sort();
      return {
        replace: raw.length,
        candidates: candidates.length === 1 ? [`${escapeWord(candidates[0] as string)} `] : candidates.map(escapeWord)
      };
    }
    const slash = word.lastIndexOf("/");
    const dir = slash === -1 ? "" : word.slice(0, slash + 1);
    const prefix = word.slice(slash + 1);
    const home = shell.getVar("HOME") ?? "";
    const base = dir.startsWith("~/") ? `${home}/${dir.slice(2)}` : dir;
    const entries = listDir(shell.sys, base).filter(
      (entry) => entry.name.startsWith(prefix) && (prefix.startsWith(".") || !entry.name.startsWith("."))
    );
    const candidates = entries
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .map((entry) => `${escapeWord(dir + entry.name)}${entry.directory ? "/" : ""}`);
    if (candidates.length === 1 && !(candidates[0] as string).endsWith("/")) candidates[0] += " ";
    return { replace: raw.length, candidates };
  };
}

/** Makes this shell the terminal's foreground group, stopping itself until it is when started in the background. */
function takeTerminal(shell: Shell): void {
  const { sys } = shell;
  if (sys.getsid(0) === sys.getpid()) {
    try {
      sys.ioctl(0, "TIOCGPGRP");
    } catch (error) {
      if (errno(error) === undefined) throw error;
      sys.ioctl(0, "TIOCSCTTY", 0);
    }
  }
  for (;;) {
    const foreground = new DataView(sys.ioctl(0, "TIOCGPGRP").slice().buffer).getInt32(0, true);
    const own = sys.getpgid(0);
    if (foreground === own) break;
    sys.kill(-own, SIG.SIGTTIN);
  }
  try {
    sys.setpgid(0, 0);
  } catch (error) {
    if (errno(error) === undefined) throw error;
  }
  sys.ioctl(0, "TIOCSPGRP", pgidBytes(sys.getpgid(0)));
}

function loadHistory(shell: Shell, editor: LineEditor): string | undefined {
  const file =
    shell.getVar("HISTFILE") ??
    (shell.getVar("HOME") === undefined ? undefined : `${shell.getVar("HOME")}/.sh_history`);
  if (file === undefined) return undefined;
  try {
    const text = decoder.decode(shell.sys.nuriteo_readfile(AT.AT_FDCWD, file, 0, 1 << 22).buf.slice());
    editor.history.push(
      ...text
        .split("\n")
        .filter((line) => line !== "")
        .slice(-HISTORY_LIMIT)
    );
  } catch (error) {
    if (errno(error) === undefined) throw error;
  }
  return file;
}

function appendHistory(shell: Shell, file: string | undefined, line: string): void {
  if (file === undefined) return;
  try {
    const fd = shell.sys.openat(AT.AT_FDCWD, file, O.O_WRONLY | O.O_CREAT | O.O_APPEND | O.O_CLOEXEC, 0o600);
    writeAll(shell.sys, fd, encoder.encode(`${line}\n`));
    shell.sys.close(fd);
  } catch (error) {
    if (errno(error) === undefined) throw error;
  }
}

/** `history -c`: empties the history file, so the next shell starts without the forgotten lines. */
function clearHistory(shell: Shell, file: string | undefined): void {
  if (file === undefined) return;
  try {
    shell.sys.close(shell.sys.openat(AT.AT_FDCWD, file, O.O_WRONLY | O.O_TRUNC | O.O_CLOEXEC, 0o600));
  } catch (error) {
    if (errno(error) === undefined) throw error;
  }
}

/** Reads input lines for a shell whose stdin is not a terminal (`sh -i < file`): byte by byte, so commands may read the rest. */
function plainLine(shell: Shell): string | undefined {
  const bytes: number[] = [];
  for (;;) {
    let chunk: Uint8Array;
    try {
      chunk = shell.sys.read(0, 1);
    } catch (error) {
      if (errno(error) === ERRNO.EINTR) continue;
      throw error;
    }
    if (chunk.byteLength === 0) return bytes.length === 0 ? undefined : decoder.decode(Uint8Array.from(bytes));
    if (chunk[0] === 10) return decoder.decode(Uint8Array.from(bytes));
    bytes.push(chunk[0] as number);
  }
}

export async function interactive(shell: Shell, source: string | undefined): Promise<number> {
  const { sys } = shell;
  const vars = shell.state.vars;
  if (!vars.has("PS1") || vars.get("PS1")?.value === "$ " || vars.get("PS1")?.value === "# ") {
    vars.set("PS1", { value: shell.bash ? "\\u@\\h:\\w\\$ " : "\\u@\\h:\\w\\$ ", exported: false, readonly: false });
  }
  if (source !== undefined) {
    const { runTopLevel } = await import("./main.ts");
    try {
      return await runTopLevel(shell, source);
    } catch (error) {
      if (error instanceof ExitSignal) return error.status;
      throw error;
    }
  }
  const tty = isTerminal(sys, 0);
  let jobs: Jobs | undefined;
  let editor: LineEditor | undefined;
  if (tty) {
    editor = new LineEditor({
      read: () => {
        try {
          return sys.read(0, 4096).slice();
        } catch (error) {
          if (errno(error) === ERRNO.EINTR) return undefined;
          if (errno(error) === ERRNO.EIO) return new Uint8Array(0);
          throw error;
        }
      },
      write: (text) => writeAll(sys, 2, encoder.encode(text)),
      columns: () => {
        try {
          return Winsize.decode(sys.ioctl(0, "TIOCGWINSZ")).ws_col || 80;
        } catch (error) {
          if (errno(error) === undefined) throw error;
          return 80;
        }
      }
    });
    editor.complete = completer(shell);
    if (shell.options.monitor) {
      takeTerminal(shell);
      // Job control acts on the terminal while a command runs, and the command's redirections may
      // have replaced fd 0 by then (`wc -l < file`, a heredoc): it keeps a copy of its own, as bash does.
      jobs = new Jobs(shell, sys.fcntl(0, F.F_DUPFD_CLOEXEC, TERMINAL_FD_MIN));
      shell.jobs = jobs;
    }
    installSignals(shell, jobs, editor);
    updateSize(shell);
  } else installSignals(shell, undefined, undefined);
  const historyFile = editor === undefined ? undefined : loadHistory(shell, editor);
  if (editor !== undefined) {
    const lines = editor.history;
    shell.history = {
      entries: lines,
      clear: () => {
        lines.length = 0;
        clearHistory(shell, historyFile);
      }
    };
  }
  let shellModes = tty ? (jobs?.shellModes ?? sys.ioctl(0, "TCGETS").slice()) : undefined;
  let pending = "";
  let warnedStopped = false;
  try {
    for (;;) {
      jobs?.reap();
      shell.interrupted = false;
      const prompt = await expandPrompt(
        shell,
        pending === "" ? (shell.getVar("PS1") ?? "$ ") : (shell.getVar("PS2") ?? "> ")
      );
      let line: string | undefined;
      if (editor !== undefined && shellModes !== undefined) {
        // The modes as they are now, as readline saves them before each line: what a command
        // such as `stty` changed stays once the line is read.
        shellModes = sys.ioctl(0, "TCGETS").slice();
        if (jobs !== undefined) jobs.shellModes = shellModes;
        sys.ioctl(0, "TCSETSW", rawModes(shellModes));
        let result;
        shell.readingCommand = true;
        try {
          result = editor.read(prompt);
        } finally {
          shell.readingCommand = false;
          sys.ioctl(0, "TCSETSW", shellModes);
        }
        if (result.kind === "interrupt") {
          pending = "";
          shell.status = 130;
          continue;
        }
        if (result.kind === "eof") {
          if (pending !== "") {
            pending = "";
            continue;
          }
          if (jobs?.stopped === true && !warnedStopped) {
            shell.writeErr("There are stopped jobs.\n");
            warnedStopped = true;
            continue;
          }
          break;
        }
        line = result.text;
      } else {
        shell.writeErr(prompt);
        shell.readingCommand = true;
        try {
          line = plainLine(shell);
        } finally {
          shell.readingCommand = false;
        }
        if (line === undefined) break;
      }
      warnedStopped = false;
      const text = pending + line + "\n";
      try {
        new Parser(text, { bash: shell.bash, aliases: shell.state.aliases, heredocsContinue: true }).parseAll();
      } catch (error) {
        if (error instanceof Incomplete) {
          pending = text;
          continue;
        }
        if (!(error instanceof ShellSyntaxError)) throw error;
      }
      pending = "";
      if (editor !== undefined && text.trim() !== "") {
        const entry = text.replace(/\n$/, "");
        if (editor.history.at(-1) !== entry) {
          editor.history.push(entry);
          if (editor.history.length > HISTORY_LIMIT) editor.history.shift();
          appendHistory(shell, historyFile, entry.replaceAll("\n", " "));
        }
      }
      try {
        await runInteractive(shell, text);
      } catch (error) {
        if (error instanceof ExitSignal) {
          if (jobs?.stopped === true && !warnedStopped) {
            shell.writeErr("There are stopped jobs.\n");
            warnedStopped = true;
            continue;
          }
          shell.status = error.status;
          break;
        }
        throw error;
      }
    }
  } catch (error) {
    // Anything the SIGHUP unwound, such as a terminal call that now fails with EIO.
    if (!shell.hungUp) throw error;
  }
  if (shell.hungUp) {
    shell.context.signals.reset(SIG.SIGHUP);
    shell.status = 128 + SIG.SIGHUP;
    try {
      await shell.runExitTrap();
    } catch {
      // The terminal is gone; the trap's own output may fail.
    }
    throw new Killed(SIG.SIGHUP);
  }
  await shell.runExitTrap();
  return shell.status;
}

/** Runs one input line's commands; errors end the line, not the shell. */
async function runInteractive(shell: Shell, text: string): Promise<void> {
  const parser = new Parser(text, { bash: shell.bash, aliases: shell.state.aliases });
  for (;;) {
    let list;
    try {
      list = parser.next();
    } catch (error) {
      if (!(error instanceof ShellSyntaxError)) throw error;
      shell.lineno = error.line;
      shell.error(error.message);
      shell.status = 2;
      return;
    }
    if (list === undefined) return;
    try {
      await shell.runList(list);
    } catch (error) {
      if (error instanceof ShellFatal) {
        shell.error(error.message);
        shell.status = error.status;
        return;
      }
      if (error instanceof Interrupt) {
        shell.writeErr("\n");
        shell.status = 130;
        return;
      }
      throw error;
    }
  }
}

function isTerminal(sys: Sys, fd: number): boolean {
  try {
    sys.ioctl(fd, "TCGETS");
    return true;
  } catch (error) {
    if (errno(error) === undefined) throw error;
    return false;
  }
}
