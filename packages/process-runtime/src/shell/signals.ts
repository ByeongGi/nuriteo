/** Signal names as `kill -l` and `trap` spell them, without the `SIG` prefix. */
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";

const NAMES: ReadonlyMap<number, string> = new Map(
  Object.entries(SYSCALL_FLAGS.signal)
    .filter(
      ([name, value]) =>
        /^SIG[A-Z0-9]+$/.test(name) &&
        !["SIG_BLOCK", "SIG_UNBLOCK", "SIG_SETMASK"].includes(name) &&
        typeof value === "number" &&
        value > 0 &&
        value < 65
    )
    .map(([name, value]) => [value as number, name.slice(3)])
);

export function signalName(signal: number): string | undefined {
  return NAMES.get(signal);
}

/** A signal by name (`INT`, `SIGINT`, case-insensitive) or number; `EXIT` and `0` are 0. */
export function signalNumber(text: string): number | undefined {
  if (/^\d+$/.test(text)) {
    const number = Number(text);
    return number === 0 || NAMES.has(number) ? number : undefined;
  }
  const name = text.toUpperCase().replace(/^SIG/, "");
  if (name === "EXIT") return 0;
  for (const [number, candidate] of NAMES) if (candidate === name) return number;
  return undefined;
}

export function signalNames(): readonly [number, string][] {
  return [...NAMES].sort(([a], [b]) => a - b);
}
