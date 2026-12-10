import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { Killed } from "../runner.ts";
import { errnoOf, quotef, strerror } from "./lib/errors.ts";
import { chunks } from "./lib/io.ts";
import { utility } from "./lib/util.ts";

const { at: AT, open: O, signal: SIG } = SYSCALL_FLAGS;

/** One destination; `fd` becomes undefined once a write to it fails, and tee carries on without it. */
type Sink = { readonly name: string; fd: number | undefined };

export default utility({
  name: "tee",
  usage: "[OPTION]... [FILE]...",
  summary: "Copy standard input to each FILE, and also to standard output, each chunk as it arrives.",
  options: [
    { key: "a", short: "a", long: "append", help: "append to the given FILEs, do not overwrite" },
    { key: "i", short: "i", long: "ignore-interrupts", help: "ignore interrupt signals" }
  ],
  main(run) {
    if (run.options.has("i")) run.context.signals.ignore(SIG.SIGINT);
    const flags = O.O_WRONLY | O.O_CREAT | O.O_CLOEXEC | (run.options.has("a") ? O.O_APPEND : O.O_TRUNC);
    const sinks: Sink[] = [{ name: "standard output", fd: 1 }];
    for (const name of run.operands) {
      try {
        sinks.push({ name, fd: run.sys.openat(AT.AT_FDCWD, name, flags, 0o666) });
      } catch (error) {
        run.error(`${quotef(name)}: ${strerror(error)}`);
      }
    }
    const write = (sink: Sink, chunk: Uint8Array) => {
      let rest = chunk;
      try {
        while (rest.byteLength > 0 && sink.fd !== undefined) rest = rest.subarray(run.sys.write(sink.fd, rest));
      } catch (error) {
        if (errnoOf(error) === ERRNO.EPIPE) throw new Killed(SIG.SIGPIPE);
        run.error(`${quotef(sink.name)}: ${strerror(error)}`);
        sink.fd = undefined;
      }
    };
    try {
      for (const chunk of chunks(run.sys, 0)) for (const sink of sinks) write(sink, chunk);
    } catch (error) {
      if (error instanceof Killed) throw error;
      run.error(`standard input: ${strerror(error)}`);
    }
    for (const sink of sinks) if (sink.fd !== undefined && sink.fd > 2) run.sys.close(sink.fd);
    return 0;
  }
});
