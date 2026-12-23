import { SyscallError } from "../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { Termios, Winsize } from "../../protocol/src/sys/index.ts";
import type { Sys } from "../../protocol/src/sys/index.ts";
import { BIN, systemPrograms } from "../src/index.ts";
import type { Program, ProgramContext } from "../src/index.ts";

export { BIN };

const { at: AT, open: O, signal: SIG, termios: T } = SYSCALL_FLAGS;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function writeAll(sys: Sys, fd: number, data: string | Uint8Array): void {
  let bytes = typeof data === "string" ? encoder.encode(data) : data;
  while (bytes.byteLength > 0) bytes = bytes.subarray(sys.write(fd, bytes));
}

export function readAll(sys: Sys, fd: number): string {
  let text = "";
  for (let chunk = sys.read(fd, 65_536); chunk.byteLength > 0; chunk = sys.read(fd, 65_536))
    text += decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}

function errnoOf(run: () => unknown): number {
  try {
    run();
    return 0;
  } catch (error) {
    if (error instanceof SyscallError) return error.errno;
    throw error;
  }
}

const echo: Program = ({ sys, argv }) => {
  writeAll(sys, 1, `${argv.slice(1).join(" ")}\n`);
  return 0;
};

const cat: Program = ({ sys }) => {
  for (let chunk = sys.read(0, 65_536); chunk.byteLength > 0; chunk = sys.read(0, 65_536)) writeAll(sys, 1, chunk);
  return 0;
};

/** Writes until the reader goes away: SIGPIPE's default action ends it. */
const yes: Program = ({ sys }) => {
  const line = encoder.encode("y\n".repeat(512));
  for (;;) writeAll(sys, 1, line);
};

const sleep: Program = ({ sys, argv }) => {
  const seconds = Number(argv[1] ?? "0");
  sys.nanosleep({ tv_sec: Math.floor(seconds), tv_nsec: Math.round((seconds % 1) * 1e9) });
  return 0;
};

/** Prints its argv, environment, and open descriptors as JSON; exits with `$EXIT_CODE`. */
const args: Program = ({ sys, argv, env }) => {
  const dir = sys.openat(AT.AT_FDCWD, "/proc/self/fd", O.O_RDONLY | O.O_DIRECTORY | O.O_CLOEXEC, 0);
  const fds = sys
    .getdents64(dir, 4096)
    .map((entry) => entry.d_name)
    .filter((name) => name !== "." && name !== ".." && Number(name) !== dir)
    .map(Number)
    .sort((a, b) => a - b);
  sys.close(dir);
  writeAll(sys, 1, `${JSON.stringify({ argv, env, fds, pid: sys.getpid(), ppid: sys.getppid() })}\n`);
  return Number(env["EXIT_CODE"] ?? "0");
};

const fail: Program = () => {
  throw new Error("boom");
};

/** Ends its worker without exit_group, as a crash would. */
const vanish: Program = async () => {
  const { exit } = await import("node:process");
  exit(0);
  return 0;
};

/** Reads stdin forever; only a signal ends it. */
const block: Program = ({ sys }) => {
  writeAll(sys, 1, "ready\n");
  for (;;) sys.read(0, 1);
};

/** Catches SIGTERM and carries on reading stdin until EOF. */
const survive: Program = ({ sys, signals }) => {
  signals.handle(SIG.SIGTERM, (signal) => writeAll(sys, 1, `caught ${signal}\n`), { restart: true });
  writeAll(sys, 1, `sigkill ${errnoOf(() => signals.handle(SIG.SIGKILL, () => undefined))}\n`);
  writeAll(sys, 1, "ready\n");
  writeAll(sys, 1, `read ${readAll(sys, 0)}`);
  return 0;
};

/** A SIGUSR1 handler interrupts a blocked read: EINTR without SA_RESTART, a resumed read with it. */
const interrupted: Program = ({ sys, signals }) => {
  signals.handle(SIG.SIGUSR1, () => writeAll(sys, 1, "handler\n"));
  writeAll(sys, 1, "ready\n");
  writeAll(sys, 1, `first read errno ${errnoOf(() => sys.read(0, 64))}\n`);
  signals.handle(SIG.SIGUSR1, () => writeAll(sys, 1, "handler\n"), { restart: true });
  writeAll(sys, 1, "ready\n");
  writeAll(sys, 1, `second read ${decoder.decode(sys.read(0, 64))}`);
  return 0;
};

/** Each node pipes the outputs of `fanout` children of depth - 1 and prints how many processes ran under it. */
const tree: Program = ({ sys, argv, image }) => {
  const depth = Number(argv[1]);
  const fanout = Number(argv[2]);
  if (depth === 0) {
    writeAll(sys, 1, "1\n");
    return 0;
  }
  const [read, write] = sys.pipe2(O.O_CLOEXEC);
  const children = Array.from({ length: fanout }, () =>
    sys.nuriteo_spawn(AT.AT_FDCWD, image.path, {
      argv: ["tree", String(depth - 1), String(fanout)],
      actions: [{ kind: "dup2", from: write, to: 1 }]
    })
  );
  sys.close(write);
  const counts = readAll(sys, read).trim().split("\n").map(Number);
  sys.close(read);
  for (const child of children) sys.wait4(child, 0);
  writeAll(sys, 1, `${counts.reduce((sum, count) => sum + count, 1)}\n`);
  return 0;
};

/** Leaves a sleeping child behind for init to adopt and reap. */
const orphan: Program = ({ sys }) => {
  const child = sys.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/sleep`, { argv: ["sleep", "0.2"] });
  writeAll(sys, 1, `${child}\n`);
  return 0;
};

/** The spawn benchmark's program: wall-clock marks for worker start, module load, program entry, and its first syscall. */
const clock: Program = ({ sys }) => {
  const entered = performance.timeOrigin + performance.now();
  sys.getppid();
  const answered = performance.timeOrigin + performance.now();
  writeAll(
    sys,
    1,
    `${JSON.stringify({ begun: Number(Reflect.get(globalThis, "begunAt") ?? 0), loaded: Number(Reflect.get(globalThis, "loadedAt") ?? 0), entered, answered })}\n`
  );
  return 0;
};

const quit: Program = () => 0;

/** Prints the global an earlier program in this worker would have left, then leaves one. */
const residue: Program = ({ sys }) => {
  writeAll(sys, 1, `${String(Reflect.get(globalThis, "__vkResidue"))}\n`);
  Reflect.set(globalThis, "__vkResidue", sys.getpid());
  return 0;
};

/** What the host's runner configuration shared with every process. */
const shared: Program = ({ sys, shared: value }) => {
  writeAll(sys, 1, `${JSON.stringify(value ?? null)}\n`);
  return 0;
};

function setRaw(sys: Sys, raw: boolean): void {
  const termios = Termios.decode(sys.ioctl(0, "TCGETS"));
  const lflag = raw ? termios.c_lflag & ~(T.ICANON | T.ECHO) : termios.c_lflag | T.ICANON | T.ECHO;
  sys.ioctl(0, "TCSETS", Termios.encode({ ...termios, c_lflag: lflag }));
}

/**
 * A terminal program on fds 0 to 2: prints each canonical line, switches to raw mode on `raw` and
 * then prints each byte, and reports window changes. `leader` takes the terminal as the session's
 * controlling terminal; `fg` makes its own process group the foreground one, as a job's child does.
 */
const tty: Program = ({ sys, argv, signals }: ProgramContext) => {
  if (argv.includes("leader")) sys.ioctl(0, "TIOCSCTTY", 0);
  if (argv.includes("fg")) {
    signals.ignore(SIG.SIGTTOU);
    const group = new Uint8Array(4);
    new DataView(group.buffer).setInt32(0, sys.getpgid(0), true);
    sys.ioctl(0, "TIOCSPGRP", group);
    signals.reset(SIG.SIGTTOU);
  }
  signals.handle(
    SIG.SIGWINCH,
    () => {
      const size = Winsize.decode(sys.ioctl(0, "TIOCGWINSZ"));
      writeAll(sys, 1, `winch ${size.ws_row}x${size.ws_col}\n`);
    },
    { restart: true }
  );
  writeAll(sys, 1, `tty ready ${sys.getpid()}\n`);
  let raw = false;
  for (;;) {
    const chunk = sys.read(0, 1024);
    if (chunk.byteLength === 0) return 0;
    if (raw) {
      writeAll(sys, 1, `bytes ${[...chunk].join(",")}\n`);
      continue;
    }
    const line = decoder.decode(chunk);
    if (line === "raw\n") {
      setRaw(sys, true);
      raw = true;
      writeAll(sys, 1, "raw on\n");
      continue;
    }
    writeAll(sys, 1, `line ${JSON.stringify(line)}\n`);
  }
};

/** Built-ins by the path the kernel resolves them to. */
export const PROGRAMS: ReadonlyMap<string, Program> = systemPrograms(
  new Map(
    Object.entries({
      echo,
      cat,
      yes,
      sleep,
      args,
      fail,
      vanish,
      block,
      survive,
      interrupted,
      tree,
      orphan,
      clock,
      quit,
      residue,
      shared,
      tty
    }).map(([name, program]) => [`${BIN}/${name}`, program])
  )
);
