/**
 * A program on the emulator and under the translator of a checkout, without a kernel: what the
 * benchmarks time. A program starts at its entry with arguments in its registers and ends with
 * an `ecall`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { compileRiscv, EXTENDED_CPU } from "../../../tooling/elf/toolchain.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import type { ElfHost } from "../src/elf/host.ts";
import type { Jit } from "../src/elf/jit.ts";
import type { Machine } from "../src/elf/machine.ts";

export const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const MIB = 1 << 20;
const PAGE = 4096;
const STACK = MIB;
const ECALL = 1;

export type Process = {
  readonly machine: Machine;
  readonly jit: Jit;
  readonly entry: number;
  /** The memory it was given. */
  readonly heap: number;
  readonly stack: number;
};

/**
 * Compiles `tests/fixtures/elf/<name>.c`, which starts at `bench`; `extended` for a processor
 * with all extensions, and `flags` besides.
 */
export function benchProgram(name: string, extended = false, flags: readonly string[] = []): Uint8Array {
  const out = `${ROOT}target/elf-fixtures/${name}${extended ? "-extended" : ""}${flags.join("")}`;
  compileRiscv([`${ROOT}tests/fixtures/elf/${name}.c`], out, {
    flags: [
      "-O2",
      "-Wl,--image-base=0x100000",
      "-Wl,--entry=bench",
      ...(extended ? [`-mcpu=${EXTENDED_CPU}`] : []),
      ...flags
    ]
  });
  return new Uint8Array(fs.readFileSync(out));
}

/**
 * A process of `program` by the checkout at `root`, with `bytes` of memory. With an `arena` it
 * also holds the first `bytes` of the memory processes share.
 */
export async function startProcess(
  root: string,
  program: Uint8Array,
  bytes: number,
  arena?: WebAssembly.Memory
): Promise<Process> {
  const load = async <T>(file: string): Promise<T> =>
    (await import(pathToFileURL(path.join(root, "packages/process-runtime/src/elf", file)).href)) as T;
  const { Machine } = await load<typeof import("../src/elf/machine.ts")>("machine.ts");
  const { Space } = await load<typeof import("../src/elf/space.ts")>("space.ts");
  const { Jit } = await load<typeof import("../src/elf/jit.ts")>("jit.ts");
  const { KIND, PROT } = await load<typeof import("../src/elf/rights.ts")>("rights.ts");
  const wasm = path.join(root, "target/rv64-emu/wasm32-unknown-unknown/release/rv64_emu.wasm");
  const compiled = await compileEmulator(fs.readFileSync(wasm));
  const emulator = arena === undefined ? compiled : { ...compiled, arena };
  const machine = Machine.create(emulator, 64 * MIB);
  if (machine === undefined) throw new Error("no memory for a machine");
  const space = new Space(machine.size - PAGE, {
    rights: machine.rights,
    zero: (from, to) => machine.bytes.fill(0, from, to),
    grow: (end) => machine.grow(end)
  });
  space.layout(16 * MIB, 17 * MIB, 18 * MIB, 0);
  const header = new DataView(program.buffer, program.byteOffset, program.byteLength);
  const segments = Number(header.getBigUint64(32, true));
  for (let index = 0; index < header.getUint16(56, true); index += 1) {
    const at = segments + index * 56;
    if (header.getUint32(at, true) !== 1) continue;
    const [offset = 0, address = 0, size = 0, room = 0] = [8, 16, 32, 40].map((field) =>
      Number(header.getBigUint64(at + field, true))
    );
    machine.bytes.set(program.subarray(offset, offset + size), address);
    const flags = header.getUint32(at + 4, true);
    space.protect(address, room, ((flags & 4) >> 2) | (flags & 2) | ((flags & 1) << 2));
  }
  const [heap, stack] = [space.map(bytes), space.map(STACK)];
  if (heap === undefined || stack === undefined) throw new Error("no room for the memory");
  space.protect(heap, bytes, PROT.read | PROT.write);
  space.protect(stack, STACK, PROT.read | PROT.write);
  if (arena !== undefined) {
    machine.windowRights.set(0, bytes / PAGE, PROT.read | PROT.write | KIND.held);
    space.noteShares();
  }
  const jit = Jit.create({ machine, space, scratch: undefined } as unknown as ElfHost, emulator.maxPages);
  if (jit === undefined) throw new Error("no room for the translator");
  return { machine, jit, entry: Number(header.getBigUint64(24, true)), heap, stack: stack + STACK - 2 * PAGE };
}

/** The microseconds of this thread's CPU time the program takes with `args`, and what it returns. */
export function timeProcess(
  { machine, jit, entry, stack }: Process,
  args: readonly number[],
  interpreted = false
): readonly [number, bigint] {
  args.forEach((value, index) => machine.setNumber(10 + index, value));
  machine.setNumber(2, stack);
  machine.pc = entry;
  const before = process.threadCpuUsage();
  let exit = 0;
  while (exit === 0) exit = interpreted ? machine.run(1 << 20) : jit.run(1 << 20);
  const used = process.threadCpuUsage(before);
  if (exit !== ECALL) {
    const [pc, fault] = [machine.pc.toString(16), machine.fault.toString(16)];
    throw new Error(`the program stopped with exit ${exit} at ${pc}, fault ${fault}`);
  }
  return [used.user + used.system, machine.x(10)];
}

export const median = (values: readonly number[]): number =>
  [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)] ?? Number.NaN;
