import { escaped } from "../../../protocol/src/sys/runtime.ts";

/** How the runner executes an image, as the kernel read it from the head of the executable. */
export const IMAGE_KINDS = ["script", "wasm", "elf"] as const;

/** `script` is any format the kernel does not know: the host runs it by path as a built-in or refuses it. */
export type ImageKind = (typeof IMAGE_KINDS)[number];

/**
 * What a new process runs, after the kernel applied `#!` lines. The strings are UTF-8 with what is
 * not kept apart: `escaped` of packages/protocol/src/sys/runtime.ts.
 */
export type ProcessImage = {
  readonly path: string;
  readonly argv: readonly string[];
  readonly envp: readonly string[];
  readonly kind: ImageKind;
  /** For the child of `nuriteo_fork`: the token its parent passed, by which the runner finds the program state to resume. */
  readonly resume?: number;
  /** The path the program was called by: a script's own, or a symbolic link's. */
  readonly called?: string;
};

/** Services the kernel asks of the host for processes. None of them may call back into the kernel. */
export type ProcessServices = {
  /** Starts the runner of `pid`, whose main task id equals the pid; returns 0 or an errno. */
  readonly startProcess: (pid: number, image: ProcessImage) => number;
  /** Stops the runner of `pid`, which exited or was killed; the kernel calls it once per process. */
  readonly stopProcess: (pid: number) => void;
  /** Raises or lowers the signal word of `task`: it has a signal whose handler its runner must run. */
  readonly signalPending: (task: number, pending: boolean) => void;
  /** The instructions the runner of `task` says it ran, 0 for one that does not count. */
  readonly instructions: (task: number) => number;
};

/** Reads the layout of `encode_image` in crates/kernel-wasm/src/host.rs. */
export function decodeProcessImage(bytes: Uint8Array): ProcessImage {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const u32 = (): number => {
    const value = view.getUint32(at, true);
    at += 4;
    return value;
  };
  const string = (): string => {
    const length = u32();
    const value = escaped(bytes.slice(at, at + length));
    at += length;
    return value;
  };
  const strings = (): string[] => Array.from({ length: u32() }, string);
  const kind = IMAGE_KINDS[u32()];
  if (kind === undefined) throw new RangeError("process image has an unknown kind");
  const path = string();
  const called = string();
  const argv = strings();
  const envp = strings();
  const resumes = u32() !== 0;
  const token = u32();
  if (at !== bytes.byteLength) throw new RangeError(`process image has ${bytes.byteLength - at} trailing bytes`);
  return { path, ...(called === "" ? {} : { called }), argv, envp, kind, ...(resumes ? { resume: token } : {}) };
}
