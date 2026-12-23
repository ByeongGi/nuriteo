import { SYSCALL_FLAGS } from "../../../../protocol/src/syscall-abi.ts";

const SIGRTMIN = 34;
const SIGRTMAX = 64;

/** Linux's names for signals 1..31, without the SIG prefix; 29 is POLL to procps and IO to glibc. */
const NAMES: ReadonlyMap<number, string> = new Map(
  Object.entries(SYSCALL_FLAGS.signal)
    .filter(
      ([name, value]) =>
        /^SIG[A-Z0-9]+$/.test(name) && name !== "SIG_BLOCK" && typeof value === "number" && value >= 1 && value <= 31
    )
    .map(([name, value]) => [value as number, name === "SIGIO" ? "POLL" : name.slice(3)])
);

/** The name procps prints for `signal`: `TERM`, `RTMIN+3`, `RTMAX`. Undefined outside 1..64 and the unused 32 and 33. */
export function signalName(signal: number): string | undefined {
  if (signal >= SIGRTMIN && signal <= SIGRTMAX) {
    if (signal === SIGRTMIN) return "RTMIN";
    if (signal === SIGRTMAX) return "RTMAX";
    return signal - SIGRTMIN <= (SIGRTMAX - SIGRTMIN) / 2 ? `RTMIN+${signal - SIGRTMIN}` : `RTMAX-${SIGRTMAX - signal}`;
  }
  return NAMES.get(signal);
}

/** A signal given as a number (0..64) or a name, any case, with or without `SIG`; `IO` is an alias of `POLL`. */
export function parseSignal(text: string): number | undefined {
  if (/^\d+$/.test(text)) {
    const value = Number(text);
    return value === 0 || signalName(value) !== undefined ? value : undefined;
  }
  const name = text.toUpperCase().replace(/^SIG/, "");
  if (name === "IO") return SYSCALL_FLAGS.signal.SIGIO;
  for (let signal = 1; signal <= SIGRTMAX; signal += 1) if (signalName(signal) === name) return signal;
  const rt = /^RT(MIN|MAX)([+-]\d+)$/.exec(name);
  if (rt === null) return undefined;
  const value = (rt[1] === "MIN" ? SIGRTMIN : SIGRTMAX) + Number(rt[2]);
  return value >= SIGRTMIN && value <= SIGRTMAX ? value : undefined;
}

export const SIGNAL_COUNT = SIGRTMAX;
