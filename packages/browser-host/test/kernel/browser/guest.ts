import { attachChannel, SyncClient } from "../../../../protocol/src/kernel-channel/index.ts";
import type { ChannelEndpoint } from "../../../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../../../protocol/src/syscall-abi.ts";
import { syncSys } from "../../../../protocol/src/sys/index.ts";

const { open: O, at: AT } = SYSCALL_FLAGS;

type Job =
  | {
      readonly script: "bench";
      readonly endpoint: ChannelEndpoint;
      readonly op: "getpid" | "newfstatat" | "openReadClose" | "readfile";
      readonly file: string;
      readonly size: number;
      readonly warmupMs: number;
      readonly durationMs: number;
      readonly batch: number;
    }
  | { readonly script: "file"; readonly endpoint: ChannelEndpoint; readonly path: string; readonly text: string }
  | { readonly script: "pipeRead"; readonly endpoint: ChannelEndpoint }
  | { readonly script: "pipeWrite"; readonly endpoint: ChannelEndpoint; readonly fd: number; readonly text: string };

function isJob(value: unknown): value is Job {
  return typeof value === "object" && value !== null && "script" in value && "endpoint" in value;
}

addEventListener("message", (event: MessageEvent<unknown>) => {
  const job = event.data;
  if (!isJob(job)) return;
  const sys = syncSys(new SyncClient(attachChannel(job.endpoint)));
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  switch (job.script) {
    case "bench": {
      const { file, size, batch } = job;
      const task = sys.getpid();
      const operations = {
        getpid: () => sys.getpid() === task,
        newfstatat: () => sys.newfstatat(AT.AT_FDCWD, file, 0).st_size === size,
        openReadClose: () => {
          const fd = sys.openat(AT.AT_FDCWD, file, O.O_RDONLY, 0);
          const ok = sys.read(fd, size).byteLength === size;
          sys.close(fd);
          return ok;
        },
        readfile: () => sys.nuriteo_readfile(AT.AT_FDCWD, file, 0, size).buf.byteLength === size
      };
      const run = operations[job.op];
      const loop = (ms: number, means: number[] | undefined) => {
        let calls = 0;
        let wrong = 0;
        const end = performance.now() + ms;
        for (let now = performance.now(); now < end; ) {
          for (let call = 0; call < batch; call += 1) if (!run()) wrong += 1;
          const after = performance.now();
          means?.push(((after - now) * 1000) / batch);
          now = after;
          calls += batch;
        }
        return { calls, wrong };
      };
      loop(job.warmupMs, undefined);
      postMessage({ kind: "warm" });
      addEventListener(
        "message",
        () => {
          const means: number[] = [];
          const started = performance.now();
          const { calls, wrong } = loop(job.durationMs, means);
          postMessage({ kind: "result", calls, wrong, elapsedMs: performance.now() - started, means });
        },
        { once: true }
      );
      return;
    }
    case "file": {
      const fd = sys.openat(AT.AT_FDCWD, job.path, O.O_CREAT | O.O_WRONLY | O.O_TRUNC, 0o644);
      sys.write(fd, encoder.encode(job.text));
      sys.close(fd);
      const back = sys.nuriteo_readfile(AT.AT_FDCWD, job.path, 0, 4096);
      postMessage({ kind: "result", text: decoder.decode(back.buf), size: back.statbuf.st_size, pid: sys.getpid() });
      return;
    }
    case "pipeRead": {
      const [readEnd, writeEnd] = sys.pipe2(0);
      postMessage({ kind: "pipe", writeEnd });
      let text = "";
      for (let part = sys.read(readEnd, 4096); part.byteLength > 0; part = sys.read(readEnd, 4096)) text += decoder.decode(part);
      postMessage({ kind: "result", text });
      return;
    }
    case "pipeWrite": {
      const written = sys.write(job.fd, encoder.encode(job.text));
      sys.close(job.fd);
      postMessage({ kind: "result", written });
      return;
    }
  }
});
