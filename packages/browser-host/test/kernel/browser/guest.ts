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
  | { readonly script: "pipeWrite"; readonly endpoint: ChannelEndpoint; readonly fd: number; readonly text: string }
  | { readonly script: "unpack"; readonly endpoint: ChannelEndpoint; readonly root: string; readonly tree: ArrayBuffer }
  | { readonly script: "walk"; readonly endpoint: ChannelEndpoint; readonly root: string };

/** A packed tree: a `u32` header length, a JSON header `{ dirs, files: [path, length][] }`, then every file's bytes in order. */
function unpackTree(tree: ArrayBuffer): { readonly dirs: string[]; readonly files: [string, Uint8Array][] } {
  const headerLength = new DataView(tree).getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(tree, 4, headerLength))) as { dirs: string[]; files: [string, number][] };
  let at = 4 + headerLength;
  const files = header.files.map(([path, length]): [string, Uint8Array] => {
    const bytes = new Uint8Array(tree, at, length);
    at += length;
    return [path, bytes];
  });
  return { dirs: header.dirs, files };
}

function fnv1a(bytes: Uint8Array): number {
  let hash = 0x811c9dc5;
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  return hash;
}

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
    case "unpack": {
      const { dirs, files } = unpackTree(job.tree);
      const started = performance.now();
      sys.mkdirat(AT.AT_FDCWD, job.root, 0o755);
      for (const dir of dirs) sys.mkdirat(AT.AT_FDCWD, `${job.root}/${dir}`, 0o755);
      let bytes = 0;
      for (const [path, content] of files) {
        const fd = sys.openat(AT.AT_FDCWD, `${job.root}/${path}`, O.O_CREAT | O.O_WRONLY | O.O_TRUNC, 0o644);
        for (let done = 0; done < content.byteLength; ) done += sys.write(fd, content.subarray(done));
        sys.close(fd);
        bytes += content.byteLength;
      }
      postMessage({ kind: "result", ms: performance.now() - started, files: files.length, bytes });
      return;
    }
    case "walk": {
      const found: string[] = [];
      const visit = (dir: string) => {
        const fd = sys.openat(AT.AT_FDCWD, dir, O.O_RDONLY | O.O_DIRECTORY, 0);
        for (let batch = sys.getdents64(fd, 65_536); batch.length > 0; batch = sys.getdents64(fd, 65_536)) {
          for (const entry of batch) {
            if (entry.d_name === "." || entry.d_name === "..") continue;
            const child = `${dir}/${entry.d_name}`;
            if (entry.d_type === SYSCALL_FLAGS.dirent.DT_DIR) visit(child);
            else if (entry.d_type === SYSCALL_FLAGS.dirent.DT_REG) found.push(child);
          }
        }
        sys.close(fd);
      };
      let started = performance.now();
      visit(job.root);
      const listMs = performance.now() - started;
      started = performance.now();
      const sizes = found.map((file) => sys.newfstatat(AT.AT_FDCWD, file, 0).st_size);
      const statMs = performance.now() - started;
      started = performance.now();
      const contents = found.map((file, at) => {
        const fd = sys.openat(AT.AT_FDCWD, file, O.O_RDONLY, 0);
        const size = sizes[at] ?? 0;
        const out = new Uint8Array(size);
        for (let done = 0; done < size; ) {
          const part = sys.read(fd, size - done);
          if (part.byteLength === 0) break;
          out.set(part, done);
          done += part.byteLength;
        }
        sys.close(fd);
        return out;
      });
      const readMs = performance.now() - started;
      const checksum = contents.reduce((total, bytes) => (total + fnv1a(bytes)) >>> 0, 0);
      postMessage({ kind: "result", listMs, statMs, readMs, files: found.length, checksum });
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
