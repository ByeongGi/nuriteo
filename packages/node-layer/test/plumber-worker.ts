// The harness's own kernel process: it seeds files, spawns guests with pipes as their stdio,
// feeds stdin, drains stdout and stderr until every writer is gone, and reaps its children.
import { parentPort, workerData } from "node:worker_threads";

import { attachChannel, SyncClient, SyscallError } from "../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { syncSys } from "../../protocol/src/sys/index.ts";
import type { Pollfd, SpawnAction } from "../../protocol/src/sys/index.ts";
import { endpoint, message } from "../../protocol/test/kernel-channel/harness.ts";

const { open: O, at: AT, poll: POLL } = SYSCALL_FLAGS;
const port = parentPort;
if (port === null) throw new Error("plumber-worker must run in a worker thread");
const sys = syncSys(new SyncClient(attachChannel(endpoint(message(workerData)["endpoint"]))));
const EEXIST = 17;
const ENOENT = 2;

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

function spawnActions(value: unknown): SpawnAction[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry): SpawnAction => {
    const action = message(entry);
    if (action["kind"] === "dup2") return { kind: "dup2", from: Number(action["from"]), to: Number(action["to"]) };
    if (action["kind"] === "chdir") return { kind: "chdir", path: String(action["path"]) };
    if (action["kind"] === "close") return { kind: "close", fd: Number(action["fd"]) };
    throw new TypeError(`unknown spawn action ${String(action["kind"])}`);
  });
}

function mkdirp(path: string): void {
  const parts = path.split("/").filter((part) => part !== "");
  for (let i = 1; i <= parts.length; i += 1) {
    try {
      sys.mkdirat(AT.AT_FDCWD, `/${parts.slice(0, i).join("/")}`, 0o755);
    } catch (error) {
      if (!(error instanceof SyscallError) || error.errno !== EEXIST) throw error;
    }
  }
}

function writeFile(path: string, bytes: Uint8Array, mode: number): void {
  mkdirp(path.slice(0, path.lastIndexOf("/")) || "/");
  const fd = sys.openat(AT.AT_FDCWD, path, O.O_CREAT | O.O_WRONLY | O.O_TRUNC, mode);
  for (let done = 0; done < bytes.byteLength;) done += sys.write(fd, bytes.subarray(done));
  sys.close(fd);
}

function readFile(path: string): Uint8Array {
  const fd = sys.openat(AT.AT_FDCWD, path, O.O_RDONLY, 0);
  const chunks: Uint8Array[] = [];
  for (;;) {
    const chunk = sys.read(fd, 1 << 20);
    if (chunk.byteLength === 0) break;
    chunks.push(chunk);
  }
  sys.close(fd);
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

type Pump = {
  readonly input?: { readonly fd: number; readonly data: Uint8Array };
  readonly outputs: readonly number[];
};

/** Feeds `input` and reads every output to EOF, waiting in ppoll on the sync slot. */
function pump({ input, outputs }: Pump): Record<number, Uint8Array> {
  const collected = new Map<number, Uint8Array[]>(outputs.map((fd) => [fd, []]));
  const open = new Set(outputs);
  let pending = input?.data ?? new Uint8Array(0);
  let inputFd = input?.fd;
  if (inputFd !== undefined && pending.byteLength === 0) {
    sys.close(inputFd);
    inputFd = undefined;
  }
  while (open.size > 0 || inputFd !== undefined) {
    const fds: Pollfd[] = [...open].map((fd) => ({ fd, events: POLL.POLLIN, revents: 0 }));
    if (inputFd !== undefined) fds.push({ fd: inputFd, events: POLL.POLLOUT, revents: 0 });
    const { fds: ready } = sys.ppoll(fds, null, null);
    for (const entry of ready) {
      if (entry.revents === 0) continue;
      if (entry.fd === inputFd) {
        pending = pending.subarray(sys.write(entry.fd, pending.subarray(0, 65536)));
        if (pending.byteLength === 0) {
          sys.close(entry.fd);
          inputFd = undefined;
        }
        continue;
      }
      const chunk = sys.read(entry.fd, 65536);
      if (chunk.byteLength === 0) {
        open.delete(entry.fd);
        sys.close(entry.fd);
      } else collected.get(entry.fd)?.push(chunk);
    }
  }
  return Object.fromEntries(
    [...collected].map(([fd, chunks]) => {
      const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
      let at = 0;
      for (const chunk of chunks) {
        out.set(chunk, at);
        at += chunk.byteLength;
      }
      return [fd, out];
    })
  );
}

port.on("message", (value: unknown) => {
  const request = message(value);
  const id = request["id"];
  try {
    switch (request["kind"]) {
      case "pid":
        port.postMessage({ id, pid: sys.getpid() });
        break;
      case "write": {
        const files = request["files"];
        if (!Array.isArray(files)) throw new TypeError("files must be an array");
        for (const entry of files) {
          const file = message(entry);
          const data = file["data"];
          if (!(data instanceof Uint8Array)) throw new TypeError("file data must be bytes");
          writeFile(String(file["path"]), data, Number(file["mode"] ?? 0o644));
        }
        port.postMessage({ id });
        break;
      }
      case "mkdir": {
        const paths = request["paths"];
        if (!Array.isArray(paths)) throw new TypeError("paths must be an array");
        for (const dir of paths) mkdirp(String(dir));
        port.postMessage({ id });
        break;
      }
      case "read":
        port.postMessage({ id, data: readFile(String(request["path"])) });
        break;
      case "unlink":
        try {
          sys.unlinkat(AT.AT_FDCWD, String(request["path"]), 0);
        } catch (error) {
          if (!(error instanceof SyscallError) || error.errno !== ENOENT) throw error;
        }
        port.postMessage({ id });
        break;
      case "spawn": {
        const pid = sys.nuriteo_spawn(AT.AT_FDCWD, String(request["path"]), {
          argv: strings(request["argv"]),
          envp: strings(request["envp"]),
          actions: spawnActions(request["actions"])
        });
        port.postMessage({ id, pid });
        break;
      }
      case "wait": {
        const reaped = sys.wait4(Number(request["pid"]), 0);
        port.postMessage({ id, pid: reaped.pid, wstatus: reaped.wstatus });
        break;
      }
      case "pipe": {
        const [read, write] = sys.pipe2(O.O_CLOEXEC);
        port.postMessage({ id, read, write });
        break;
      }
      case "close": {
        const fds = request["fds"];
        if (Array.isArray(fds)) for (const fd of fds) sys.close(Number(fd));
        port.postMessage({ id });
        break;
      }
      case "pump": {
        const input = request["input"];
        const outputs = request["outputs"];
        const spec: Pump =
          input === undefined
            ? { outputs: Array.isArray(outputs) ? outputs.map(Number) : [] }
            : (() => {
                const inputMessage = message(input);
                const data = inputMessage["data"];
                return {
                  input: {
                    fd: Number(inputMessage["fd"]),
                    data: data instanceof Uint8Array ? data : new Uint8Array(0)
                  },
                  outputs: Array.isArray(outputs) ? outputs.map(Number) : []
                };
              })();
        port.postMessage({ id, outputs: pump(spec) });
        break;
      }
      default:
        throw new Error(`unknown plumber request ${String(request["kind"])}`);
    }
  } catch (error) {
    port.postMessage({ id, error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) });
  }
});
