import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

import { AsyncClient, attachChannel } from "../../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { asyncSys } from "../../../protocol/src/sys/index.ts";
import { KernelHost } from "../../src/kernel/kernel-host.ts";
import { KernelBootError } from "../../src/kernel/kernel-module.ts";
import { KernelWorkerClient } from "../../src/kernel/kernel-worker-client.ts";
import type { StorageConfig } from "../../src/kernel/kernel-worker-protocol.ts";
import { MemoryDevice } from "../../src/storage-opfs/device.ts";
import { kernelWasmBytes } from "./harness.ts";

const { open: O, at: AT } = SYSCALL_FLAGS;
const PROGRAMS = ["/bin/tool", "/usr/bin/other"];
const GiB = 1 << 30;
let checks = 0;

function check(label: string): void {
  checks += 1;
  console.log(`  ok ${label}`);
}

type Sys = ReturnType<typeof asyncSys>;

/** A kernel worker on `storage`, with placeholders for `PROGRAMS`, and a main-thread process. */
async function boot(storage: StorageConfig): Promise<{ client: KernelWorkerClient; worker: Worker; sys: Sys }> {
  const worker = new Worker(new URL("../../src/kernel/kernel-worker.ts", import.meta.url));
  const client = new KernelWorkerClient({
    postMessage: (command) => worker.postMessage(command),
    onMessage: (listener) => worker.on("message", listener)
  });
  await client.boot(kernelWasmBytes(), {
    storage,
    runner: { entry: new URL("./guest-worker.ts", import.meta.url).href, programs: PROGRAMS }
  });
  return { client, worker, sys: asyncSys(new AsyncClient(attachChannel((await client.spawn()).endpoint))) };
}

async function writeFile(sys: Sys, file: string, bytes: Uint8Array, mode = 0o644): Promise<void> {
  const fd = await sys.openat(AT.AT_FDCWD, file, O.O_CREAT | O.O_WRONLY | O.O_TRUNC, mode);
  for (let at = 0; at < bytes.length; at += 1 << 16) await sys.write(fd, bytes.subarray(at, at + (1 << 16)));
  await sys.close(fd);
}

async function readFile(sys: Sys, file: string): Promise<Uint8Array> {
  const fd = await sys.openat(AT.AT_FDCWD, file, O.O_RDONLY, 0);
  const size = (await sys.newfstatat(AT.AT_FDCWD, file, 0)).st_size;
  const out = new Uint8Array(size);
  for (let at = 0; at < size;) {
    const chunk = await sys.read(fd, Math.min(1 << 16, size - at));
    if (chunk.length === 0) break;
    out.set(chunk, at);
    at += chunk.length;
  }
  await sys.close(fd);
  return out;
}

function pattern(size: number, seed: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) bytes[i] = (i * 31 + seed) & 0xff;
  return bytes;
}

/** The parts of `stat` a reboot must keep: identity, mode, links, size, and every time. */
async function identity(sys: Sys, file: string): Promise<string> {
  const st = await sys.newfstatat(AT.AT_FDCWD, file, AT.AT_SYMLINK_NOFOLLOW);
  return [
    st.st_ino,
    st.st_mode,
    st.st_nlink,
    st.st_uid,
    st.st_size,
    st.st_mtime,
    st.st_mtime_nsec,
    st.st_ctime,
    st.st_ctime_nsec
  ]
    .map(String)
    .join(" ");
}

async function names(sys: Sys, dir: string): Promise<string[]> {
  const fd = await sys.openat(AT.AT_FDCWD, dir, O.O_RDONLY | O.O_DIRECTORY, 0);
  const entries = await sys.getdents64(fd, 65_536);
  await sys.close(fd);
  return entries
    .map((entry) => entry.d_name)
    .filter((name) => name !== "." && name !== "..")
    .sort();
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "vk-persist-"));
try {
  {
    const storage: StorageConfig = { kind: "directory", path: path.join(scratch, "project") };
    const files = new Map<string, Uint8Array>([
      ["/workspace/app/package.json", new TextEncoder().encode('{"name":"app"}\n')],
      ["/workspace/app/src/main.ts", pattern(5000, 1)],
      ["/workspace/app/node_modules/big/index.js", pattern(3 * (1 << 20) + 17, 2)],
      ["/home/user/.npmrc", new TextEncoder().encode("fund=false\n")]
    ]);
    const first = await boot(storage);
    for (const dir of [
      "/workspace/app",
      "/workspace/app/src",
      "/workspace/app/node_modules",
      "/workspace/app/node_modules/big"
    ]) {
      await first.sys.mkdirat(AT.AT_FDCWD, dir, 0o755);
    }
    for (const [file, bytes] of files) await writeFile(first.sys, file, bytes);
    await first.sys.symlinkat("src/main.ts", AT.AT_FDCWD, "/workspace/app/entry");
    await first.sys.linkat(AT.AT_FDCWD, "/workspace/app/src/main.ts", AT.AT_FDCWD, "/workspace/app/main-link.ts", 0);
    await first.sys.fchmodat(AT.AT_FDCWD, "/workspace/app/package.json", 0o600);
    const sparse = await first.sys.openat(AT.AT_FDCWD, "/workspace/app/sparse.img", O.O_CREAT | O.O_RDWR, 0o644);
    await first.sys.ftruncate(sparse, GiB);
    await first.sys.pwrite64(sparse, new Uint8Array([1, 2, 3]), GiB - 3);
    await first.sys.close(sparse);
    await writeFile(first.sys, "/tmp/scratch.txt", new Uint8Array([9]));
    const watched = [
      "/workspace/app/package.json",
      "/workspace/app/src/main.ts",
      "/workspace/app/entry",
      "/workspace/app/sparse.img",
      "/workspace/app",
      "/bin/tool"
    ];
    const before = await Promise.all(watched.map((file) => identity(first.sys, file)));
    await first.client.stop();
    await first.worker.terminate();

    const second = await boot(storage);
    for (const [file, bytes] of files)
      assert.deepEqual(await readFile(second.sys, file), bytes, `${file} survives the restart`);
    check(
      `${files.size} files up to ${(3 * (1 << 20) + 17).toLocaleString()} bytes read back after a worker restart on a directory device`
    );
    assert.deepEqual(
      await Promise.all(watched.map((file) => identity(second.sys, file))),
      before,
      "inode numbers, modes, links, sizes, and times survive"
    );
    check("inode numbers, modes, link counts, sizes, and times survive the restart");
    assert.equal(
      new TextDecoder().decode(await second.sys.readlinkat(AT.AT_FDCWD, "/workspace/app/entry", 256)),
      "src/main.ts"
    );
    assert.equal(
      (await second.sys.newfstatat(AT.AT_FDCWD, "/workspace/app/main-link.ts", 0)).st_nlink,
      2,
      "the hard link survives"
    );
    const reopened = await second.sys.openat(AT.AT_FDCWD, "/workspace/app/sparse.img", O.O_RDONLY, 0);
    assert.deepEqual(await second.sys.pread64(reopened, 3, GiB - 3), new Uint8Array([1, 2, 3]));
    assert.deepEqual(await second.sys.pread64(reopened, 4, 1 << 20), new Uint8Array(4), "the hole reads as zeros");
    await second.sys.close(reopened);
    check("a symlink, a hard link, and a 1 GiB sparse file survive");
    await assert.rejects(second.sys.newfstatat(AT.AT_FDCWD, "/tmp/scratch.txt", 0), "/tmp starts empty");
    assert.deepEqual(await names(second.sys, "/bin"), ["tool"]);
    assert.deepEqual(await names(second.sys, "/usr/bin"), ["other"]);
    check("/tmp starts empty, and the placeholders installed again are neither duplicated nor rewritten");
    await second.client.stop();
    await second.worker.terminate();
  }

  {
    const device = new MemoryDevice();
    const first = await KernelHost.boot(kernelWasmBytes(), { storage: device });
    const serving = first.run();
    const sys = asyncSys(new AsyncClient(attachChannel(first.spawn().endpoint)));
    await writeFile(sys, "/home/user/notes.txt", new TextEncoder().encode("kept"));
    first.sync();
    first.server.stop();
    await serving;
    const second = await KernelHost.boot(kernelWasmBytes(), { storage: device });
    const again = second.run();
    const reader = asyncSys(new AsyncClient(attachChannel(second.spawn().endpoint)));
    assert.equal(new TextDecoder().decode(await readFile(reader, "/home/user/notes.txt")), "kept");
    second.server.stop();
    await again;
    check("an in-process kernel on a memory device keeps what it synced across a reboot");
  }

  {
    const dir = path.join(scratch, "damaged");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "pack-7"), "not a store");
    await assert.rejects(
      KernelHost.boot(kernelWasmBytes(), {
        storage: new (await import("../../src/storage-opfs/node-device.ts")).NodeDevice(dir)
      }),
      (error: unknown) =>
        error instanceof KernelBootError && error.failure === "corrupt" && /without a superblock/.test(error.message)
    );
    const worker = new Worker(new URL("../../src/kernel/kernel-worker.ts", import.meta.url));
    const client = new KernelWorkerClient({
      postMessage: (command) => worker.postMessage(command),
      onMessage: (listener) => worker.on("message", listener)
    });
    await assert.rejects(
      client.boot(kernelWasmBytes(), { storage: { kind: "directory", path: dir } }),
      (error: unknown) => error instanceof KernelBootError && error.failure === "corrupt"
    );
    await worker.terminate();
    check("a damaged store fails boot with KernelBootError corrupt, in process and through the worker");
  }
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}

console.log(`kernel persistence test ok (${checks} checks)`);
