import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { helpText } from "./lib/args.ts";
import { strerror } from "./lib/errors.ts";
import { parseSignal, SIGNAL_COUNT, signalName } from "./lib/signal-names.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const { SIGTERM } = SYSCALL_FLAGS.signal;
const NAME = "kill";
const USAGE = "[-s SIGNAL | -SIGNAL | -n NUM] PID... | -l [SIGNAL] | -L";
const SUMMARY =
  "Send a signal (default TERM) to each PID; a negative PID names a process group, and signal 0 only checks that the process exists. As procps kill.";
const TABLE = [
  {
    key: "s",
    short: "s",
    long: "signal",
    arg: "required" as const,
    value: "SIGNAL",
    help: "the signal to send, by name or number; -SIGNAL is the same"
  },
  { key: "n", short: "n", arg: "required" as const, value: "NUM", help: "the signal to send, by number" },
  {
    key: "l",
    short: "l",
    long: "list",
    arg: "optional" as const,
    value: "SIGNAL",
    help: "list signal names, or convert SIGNAL between name and number"
  },
  { key: "L", short: "L", long: "table", help: "list signal names and numbers in a table" }
];

function list(run: Run, signal: string | undefined): number {
  if (signal === undefined) {
    const names = Array.from({ length: SIGNAL_COUNT }, (_, index) => signalName(index + 1)).filter(
      (name) => name !== undefined
    );
    run.out.text(`${names.join(" ")}\n`);
    return 0;
  }
  const number = parseSignal(signal.replace(/^-/, ""));
  if (number === undefined) run.fail(`unknown signal name ${signal}`);
  run.out.text(/^\d+$/.test(signal) ? `${signalName(number) ?? number}\n` : `${number}\n`);
  return 0;
}

function table(run: Run): number {
  const cells: string[] = [];
  for (let signal = 1; signal <= SIGNAL_COUNT; signal += 1) {
    const name = signalName(signal);
    if (name !== undefined) cells.push(`${String(signal).padStart(2)} ${name.padEnd(8)}`);
  }
  for (let at = 0; at < cells.length; at += 7)
    run.out.text(
      `${cells
        .slice(at, at + 7)
        .join(" ")
        .trimEnd()}\n`
    );
  return 0;
}

function signalArg(run: Run, text: string): number {
  return parseSignal(text) ?? run.fail(`unknown signal name ${text}`);
}

export default utility({
  name: NAME,
  usage: USAGE,
  summary: SUMMARY,
  options: [],
  parse: false,
  main(run) {
    const args = run.operands;
    if (args[0] === "--help") {
      run.out.text(helpText(NAME, USAGE, SUMMARY, TABLE));
      return 0;
    }
    let signal: number | undefined;
    const pids: string[] = [];
    for (let at = 0; at < args.length; at += 1) {
      const arg = args[at] as string;
      const next = (): string =>
        args[(at += 1)] ?? run.usage(`option requires an argument -- '${arg.replace(/^-+/, "")}'`);
      if (arg === "--") {
        pids.push(...args.slice(at + 1));
        break;
      }
      if (arg === "-l" || arg === "--list") return list(run, args[at + 1]);
      if (arg.startsWith("--list=")) return list(run, arg.slice(7));
      if (arg === "-L" || arg === "--table") return table(run);
      if (arg === "-s" || arg === "--signal" || arg === "-n") signal = signalArg(run, next());
      else if (arg.startsWith("--signal=")) signal = signalArg(run, arg.slice(9));
      else if (/^-[sn]./.test(arg)) signal = signalArg(run, arg.slice(2));
      else if (
        arg.startsWith("-") &&
        arg !== "-" &&
        signal === undefined &&
        pids.length === 0 &&
        parseSignal(arg.slice(1)) !== undefined
      )
        signal = parseSignal(arg.slice(1));
      else if (/^-?\d+$/.test(arg)) pids.push(arg);
      else if (arg.startsWith("-")) run.usage(`invalid option -- '${arg.slice(1)}'`);
      else run.error(`cannot find process "${arg}"`);
    }
    if (pids.length === 0 && run.status === 0) run.usage("not enough arguments");
    for (const pid of pids) {
      if (!/^-?\d+$/.test(pid)) {
        run.error(`cannot find process "${pid}"`);
        continue;
      }
      try {
        run.sys.kill(Number(pid), signal ?? SIGTERM);
      } catch (error) {
        run.error(`(${pid}) - ${strerror(error)}`);
      }
    }
    return 0;
  }
});
