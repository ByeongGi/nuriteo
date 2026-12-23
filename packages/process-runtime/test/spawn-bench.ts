import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import type { AsyncSys } from "../../protocol/src/sys/index.ts";
import { BIN } from "./programs.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;

/** Milliseconds per phase of one spawn, on the shared wall clock (timeOrigin + now). */
export type SpawnSample = {
  readonly spawnCall: number;
  readonly workerStart: number;
  readonly moduleLoad: number;
  readonly runnerSetup: number;
  readonly firstSyscall: number;
  readonly toFirstSyscall: number;
  readonly exitAndReap: number;
  readonly toExit: number;
};

const now = (): number => performance.timeOrigin + performance.now();

/** Spawns the `clock` program `count` times, one at a time, from a host-driven process. */
export async function sampleSpawns(shell: AsyncSys, reader: AsyncSys, count: number): Promise<SpawnSample[]> {
  const samples: SpawnSample[] = [];
  const decoder = new TextDecoder();
  for (let index = 0; index < count; index += 1) {
    const [read, write] = await shell.pipe2(O.O_CLOEXEC);
    const start = now();
    const pid = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/clock`, {
      argv: ["clock"],
      actions: [{ kind: "dup2", from: write, to: 1 }]
    });
    const spawned = now();
    await shell.close(write);
    let text = "";
    for (let chunk = await reader.read(read, 4096); chunk.byteLength > 0; chunk = await reader.read(read, 4096))
      text += decoder.decode(chunk.slice());
    await reader.wait4(pid, 0);
    const reaped = now();
    await shell.close(read);
    const marks = JSON.parse(text) as {
      readonly begun: number;
      readonly loaded: number;
      readonly entered: number;
      readonly answered: number;
    };
    samples.push({
      spawnCall: spawned - start,
      workerStart: marks.begun - start,
      moduleLoad: marks.loaded - marks.begun,
      runnerSetup: marks.entered - marks.loaded,
      firstSyscall: marks.answered - marks.entered,
      toFirstSyscall: marks.answered - start,
      exitAndReap: reaped - marks.answered,
      toExit: reaped - start
    });
  }
  return samples;
}

export function percentile(values: readonly number[], fraction: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))] ?? Number.NaN;
}

/** Median and p99 of each phase. */
export function summarize(
  samples: readonly SpawnSample[]
): Record<keyof SpawnSample, { readonly median: number; readonly p99: number }> {
  const keys = Object.keys(samples[0] ?? {}) as (keyof SpawnSample)[];
  return Object.fromEntries(
    keys.map((key) => {
      const values = samples.map((sample) => sample[key]);
      return [key, { median: percentile(values, 0.5), p99: percentile(values, 0.99) }];
    })
  ) as Record<keyof SpawnSample, { readonly median: number; readonly p99: number }>;
}
