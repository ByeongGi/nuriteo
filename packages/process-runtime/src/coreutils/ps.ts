import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { helpText } from "./lib/args.ts";
import { quote } from "./lib/errors.ts";
import { Accounts } from "./lib/passwd.ts";
import { bootTime, readProcesses, TICKS } from "./lib/proc.ts";
import type { ProcessInfo } from "./lib/proc.ts";
import { fields, parseZone, strftime } from "./lib/time.ts";
import type { Zone } from "./lib/time.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

/** What a column needs besides the process: names, the clock, and the zone STIME is shown in. */
type Context = { readonly accounts: Accounts; readonly boot: number; readonly now: number; readonly zone: Zone };

/** One output column: its default header, minimum width, alignment, and value. */
type Field = {
  readonly header: string;
  readonly width: number;
  readonly right: boolean;
  readonly value: (info: ProcessInfo, context: Context) => string;
};

/** `/proc/<pid>/stat`'s tty_nr as procps names it: `pts/N`, `ttyN`, or `?` for none. */
function ttyName(tty: number): string {
  if (tty === 0) return "?";
  const major = (tty >> 8) & 0xfff;
  const minor = (tty & 0xff) | ((tty >> 12) & 0xfff00);
  if (major === 136) return `pts/${minor}`;
  if (major === 4) return `tty${minor}`;
  if (major === 5 && minor === 0) return "tty";
  return `${major},${minor}`;
}

function cpuTime(ticks: number): string {
  const seconds = Math.floor(ticks / TICKS);
  const two = (value: number) => String(value).padStart(2, "0");
  const days = Math.floor(seconds / 86_400);
  const clock = `${two(Math.floor((seconds % 86_400) / 3600))}:${two(Math.floor((seconds % 3600) / 60))}:${two(seconds % 60)}`;
  return days > 0 ? `${days}-${clock}` : clock;
}

/** procps' STIME: the time of day within the last day, the date within the last year, else the year. */
function startTime(info: ProcessInfo, context: Context): string {
  const start = context.boot + Math.floor(info.start / TICKS);
  const age = context.now - start;
  const format = age < 86_400 ? "%H:%M" : age < 365 * 86_400 ? "%b%d" : "%Y";
  return strftime(format, fields({ sec: start, nsec: 0 }, context.zone));
}

function stat(info: ProcessInfo): string {
  return `${info.state}${info.pid === info.sid ? "s" : ""}${info.tty !== 0 && info.pgid === info.tpgid ? "+" : ""}`;
}

function command(info: ProcessInfo): string {
  return info.args.length === 0 ? `[${info.comm}]` : info.args.join(" ");
}

const number = (pick: (info: ProcessInfo) => number) => (info: ProcessInfo) => String(pick(info));
const user = (info: ProcessInfo, context: Context) => context.accounts.byUid(info.uid)?.name ?? String(info.uid);
/** The kernel does not account CPU or memory use per process; procps would read these from /proc. */
const zero = (text: string) => () => text;

const FIELDS: Readonly<Record<string, Field>> = {
  pid: { header: "PID", width: 7, right: true, value: number((info) => info.pid) },
  ppid: { header: "PPID", width: 7, right: true, value: number((info) => info.ppid) },
  pgid: { header: "PGID", width: 7, right: true, value: number((info) => info.pgid) },
  sid: { header: "SID", width: 7, right: true, value: number((info) => info.sid) },
  stat: { header: "STAT", width: 4, right: false, value: stat },
  s: { header: "S", width: 1, right: false, value: (info) => info.state },
  tty: { header: "TT", width: 8, right: false, value: (info) => ttyName(info.tty) },
  comm: { header: "COMMAND", width: 0, right: false, value: (info) => info.comm },
  args: { header: "COMMAND", width: 0, right: false, value: command },
  cmd: { header: "CMD", width: 0, right: false, value: command },
  time: { header: "TIME", width: 8, right: true, value: (info) => cpuTime(info.ticks) },
  uid: { header: "UID", width: 5, right: true, value: number((info) => info.uid) },
  user: { header: "USER", width: 8, right: false, value: user },
  c: { header: "C", width: 1, right: true, value: zero("0") },
  stime: { header: "STIME", width: 5, right: false, value: startTime },
  pcpu: { header: "%CPU", width: 4, right: true, value: zero("0.0") },
  pmem: { header: "%MEM", width: 4, right: true, value: zero("0.0") },
  vsz: { header: "VSZ", width: 6, right: true, value: zero("0") },
  rss: { header: "RSS", width: 5, right: true, value: zero("0") }
};

const ALIASES: Readonly<Record<string, string>> = {
  command: "args",
  ucmd: "comm",
  ucomm: "comm",
  tname: "tty",
  tt: "tty",
  sess: "sid",
  session: "sid",
  pgrp: "pgid",
  euid: "uid",
  euser: "user",
  cputime: "time",
  start: "stime",
  start_time: "stime",
  state: "s",
  "%cpu": "pcpu",
  "%mem": "pmem",
  vsize: "vsz",
  rssize: "rss"
};

/** The built-in formats, one `-o` item each so that renamed headers stay apart. */
const DEFAULT_FORMAT = ["pid", "tty=TTY", "time", "comm=CMD"];
const FULL_FORMAT = ["user=UID", "pid", "ppid", "c", "stime", "tty=TTY", "time", "args=CMD"];
const USER_FORMAT = ["user", "pid", "pcpu", "pmem", "vsz", "rss", "tty=TTY", "stat", "start=START", "time", "args"];

type Column = { readonly field: Field; readonly header: string };

/** `-o` lists: comma- or space-separated names; `name=Header` ends the list, its header taking the rest verbatim. */
function columns(run: Run, formats: readonly string[]): Column[] {
  const result: Column[] = [];
  for (const format of formats) {
    const eq = format.indexOf("=");
    const names = (eq === -1 ? format : format.slice(0, eq)).split(/[\s,]+/).filter((name) => name !== "");
    names.forEach((raw, index) => {
      const name = raw.toLowerCase();
      const field = FIELDS[ALIASES[name] ?? name] ?? run.usage(`unknown user-defined format specifier ${quote(name)}`);
      const renamed = eq !== -1 && index === names.length - 1;
      result.push({ field, header: renamed ? format.slice(eq + 1) : field.header });
    });
  }
  return result;
}

/** Which processes to list and how. */
type Request = {
  all: boolean;
  bsd: boolean;
  mine: boolean;
  needTty: boolean;
  full: boolean;
  bsdUser: boolean;
  formats: string[];
  pids: number[];
  headers: boolean;
};

const NAME = "ps";
const USAGE = "[-e|-A] [-f] [-o FORMAT]... [-p PID,...] [--no-headers] | ps [aux]";
const SUMMARY =
  "Report a snapshot of the processes in /proc. With no options, those of the current user in this session. BSD letters without a dash: a (all users), x (also without a terminal), u (user-oriented format), as in 'ps aux'. TTY is ? and TIME, %CPU, %MEM, VSZ and RSS are 0 because the kernel does not track them.";
const TABLE = [
  { key: "e", short: "e", help: "select all processes (-A is the same)" },
  { key: "f", short: "f", help: "full format: UID PID PPID C STIME TTY TIME CMD" },
  {
    key: "o",
    short: "o",
    arg: "required" as const,
    value: "FORMAT",
    help: `user-defined columns: ${Object.keys(FIELDS).join(",")}, each NAME=HEADER to rename`
  },
  { key: "p", short: "p", arg: "required" as const, value: "PIDS", help: "select by process ID" },
  { key: "h", long: "no-headers", help: "print no header line" }
];

function parse(run: Run): Request {
  const request: Request = {
    all: false,
    bsd: false,
    mine: true,
    needTty: false,
    full: false,
    bsdUser: false,
    formats: [],
    pids: [],
    headers: true
  };
  const args = run.operands;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] as string;
    if (arg === "--no-headers" || arg === "--no-heading") request.headers = false;
    else if (arg.startsWith("--")) run.usage(`unrecognized option ${quote(arg)}`);
    else if (arg.startsWith("-")) {
      for (let index = 1; index < arg.length; index += 1) {
        const letter = arg[index] as string;
        if (letter === "e" || letter === "A") request.all = true;
        else if (letter === "f") request.full = true;
        else if (letter === "o" || letter === "p") {
          const value =
            index + 1 < arg.length
              ? arg.slice(index + 1)
              : (args[(at += 1)] ?? run.usage(`option requires an argument -- '${letter}'`));
          if (letter === "o") request.formats.push(value);
          else
            request.pids.push(
              ...value
                .split(/[\s,]+/)
                .filter((pid) => pid !== "")
                .map((pid) =>
                  /^\d+$/.test(pid) ? Number(pid) : run.usage(`process ID list syntax error: ${quote(pid)}`)
                )
            );
          break;
        } else run.usage(`invalid option -- '${letter}'`);
      }
    } else {
      request.bsd = true;
      request.needTty = !arg.includes("x");
      for (const letter of arg) {
        if (letter === "a") request.mine = false;
        else if (letter === "x") request.needTty = false;
        else if (letter === "u") request.bsdUser = true;
        else run.usage(`unsupported BSD option ${quote(letter)}`);
      }
    }
  }
  return request;
}

export default utility({
  name: NAME,
  usage: USAGE,
  summary: SUMMARY,
  options: [],
  parse: false,
  main(run) {
    if (run.operands[0] === "--help") {
      run.out.text(helpText(NAME, USAGE, SUMMARY, TABLE));
      return 0;
    }
    const request = parse(run);
    const format =
      request.formats.length > 0
        ? request.formats
        : request.bsdUser
          ? USER_FORMAT
          : request.full
            ? FULL_FORMAT
            : DEFAULT_FORMAT;
    const shown = columns(run, format);
    const { sys } = run;
    const self = sys.getpid();
    const euid = sys.geteuid();
    const session = sys.getsid(0);
    const selected = readProcesses(sys).filter((info) => {
      if (request.pids.length > 0) return request.pids.includes(info.pid);
      if (request.all) return true;
      if (request.bsd)
        return (!request.mine || info.uid === euid) && (!request.needTty || info.tty !== 0 || info.pid === self);
      return info.uid === euid && info.sid === session;
    });
    const now = sys.clock_gettime(SYSCALL_FLAGS.clock.CLOCK_REALTIME).tv_sec;
    const context: Context = { accounts: new Accounts(sys), boot: bootTime(sys), now, zone: parseZone(run.env["TZ"]) };
    const rows = selected.map((info) => shown.map(({ field }) => field.value(info, context)));
    const widths = shown.map((column, index) =>
      Math.max(column.field.width, column.header.length, ...rows.map((row) => (row[index] as string).length))
    );
    const line = (cells: readonly string[]) =>
      cells
        .map((cell, index) => {
          const last = index === cells.length - 1;
          const width = widths[index] as number;
          return (shown[index] as Column).field.right ? cell.padStart(width) : last ? cell : cell.padEnd(width);
        })
        .join(" ");
    if (request.headers && shown.some((column) => column.header !== ""))
      run.out.text(`${line(shown.map((column) => column.header))}\n`);
    for (const row of rows) run.out.text(`${line(row)}\n`);
    return request.pids.length > 0 && selected.length === 0 ? 1 : 0;
  }
});
