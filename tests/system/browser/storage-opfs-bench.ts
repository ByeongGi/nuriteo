import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";

import { MemoryDevice } from "../../../packages/browser-host/src/storage-opfs/device.ts";
import { StorageStore } from "../../../packages/browser-host/src/storage-opfs/storage-module.ts";
import { packTree } from "../../../packages/browser-host/src/storage-opfs/storage-worker-protocol.ts";
import type { TreeEntry } from "../../../packages/browser-host/src/storage-opfs/storage-worker-protocol.ts";

const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const wasmPath = new URL("../../../target/wasm32-unknown-unknown/release/system_storage_wasm.wasm", import.meta.url);
if (!fs.existsSync(wasmPath)) throw new Error(`${wasmPath.pathname} is missing; run pnpm build:storage-wasm`);
const treeRoot = process.env.BENCH_TREE;
if (treeRoot === undefined || !fs.existsSync(treeRoot)) throw new Error("set BENCH_TREE to a node_modules directory to load");
const runs = Number(process.env.RUNS ?? 5);
/** Smaller than the store's 64 MiB default so a tree of tens of MB seals packs that compaction can retire. */
const packCap = Number(process.env.PACK_CAP ?? 8 << 20);

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32c(bytes: Uint8Array): string {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
}

function walk(dir: string, prefix: string, out: TreeEntry[]): void {
  for (const dirent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, dirent.name);
    const at = `${prefix}/${dirent.name}`;
    if (dirent.isSymbolicLink()) out.push({ path: at, kind: "symlink", data: new TextEncoder().encode(fs.readlinkSync(full)) });
    else if (dirent.isDirectory()) {
      out.push({ path: at, kind: "dir", data: new Uint8Array(0) });
      walk(full, at, out);
    } else if (dirent.isFile()) out.push({ path: at, kind: "file", data: new Uint8Array(fs.readFileSync(full)) });
  }
}

const entries: TreeEntry[] = [];
walk(treeRoot, "/node_modules", entries);
const files = entries.filter((entry) => entry.kind === "file");
const halfFiles = files.filter((_, i) => i % 2 === 0);
const tree = packTree(entries);
const halfTree = packTree(halfFiles);
const sourceBytes = files.reduce((sum, file) => sum + file.data.length, 0);
const expected = new Map(entries.map((entry) => [entry.path, entry.kind === "dir" ? "d" : `${entry.kind === "file" ? "f" : "l"} ${entry.data.length} ${crc32c(entry.data)}`]));

/** Returns the paths whose manifest line disagrees with the source tree. */
function mismatches(manifest: string): string[] {
  const seen = new Map<string, string>();
  for (const line of manifest.split("\n").filter(Boolean)) {
    const [kind, size, crc, ...rest] = line.split(" ");
    seen.set(rest.join(" "), kind === "d" ? "d" : `${kind} ${size} ${crc}`);
  }
  const wrong = [...expected].filter(([at, want]) => seen.get(at) !== want).map(([at]) => at);
  const extra = [...seen.keys()].filter((at) => at !== "/node_modules" && !expected.has(at));
  return [...wrong, ...extra];
}

async function nodeMemoryBaseline() {
  const wasm = await WebAssembly.compile(fs.readFileSync(wasmPath));
  const device = new MemoryDevice();
  const store = await StorageStore.instantiate(wasm, device);
  store.open(packCap);
  let t = performance.now();
  for (const entry of entries) store.put(entry.path, entry.kind, entry.data);
  store.commit();
  const writeMs = performance.now() - t;
  store.close();
  t = performance.now();
  store.open(packCap);
  const replayMs = performance.now() - t;
  t = performance.now();
  for (const file of files) store.get(file.path);
  const readAllMs = performance.now() - t;
  assert.deepEqual(mismatches(store.manifest()), [], "in-memory baseline manifest matches the source");
  return { writeMs, replayMs, readAllMs };
}

const server = spawn(process.execPath, [new URL("../../fixtures/runtime-lab/server.ts", import.meta.url).pathname], {
  env: { ...process.env, PORT: "0" },
  stdio: ["ignore", "pipe", "inherit"]
});
const [line] = await once(server.stdout, "data");
const baseUrl = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
if (!baseUrl) throw new Error(`could not parse runtime-lab URL from ${line}`);
const browser = await chromium.launch({ headless: true, executablePath: chromePath });

try {
  const baseline = await nodeMemoryBaseline();
  const page = await browser.newPage();
  page.on("crash", () => console.error("bench page crashed"));
  page.on("console", (message) => {
    if (message.type() === "error") console.error(`page: ${message.text()}`);
  });
  const serve = (pattern: string, body: Buffer | Uint8Array, type: string) =>
    page.route(pattern, (route) => route.fulfill({ body: Buffer.from(body), headers: { "Content-Type": type, "Cross-Origin-Resource-Policy": "same-origin" } }));
  await serve("**/system_storage_wasm.wasm", fs.readFileSync(wasmPath), "application/wasm");
  // Playwright sends a fulfilled body over its pipe in one message, which a tree of a few hundred
  // MB overflows; the page fetches the tree in pieces instead.
  const PIECE = 32 << 20;
  for (const [name, bytes] of [["bench-tree", tree], ["bench-half-tree", halfTree]] as const) {
    await page.route(`**/${name}/*`, (route) => {
      const piece = Number(new URL(route.request().url()).pathname.split("/").pop());
      if (piece * PIECE >= bytes.length) return route.fulfill({ status: 404 });
      return route.fulfill({
        body: Buffer.from(bytes.subarray(piece * PIECE, (piece + 1) * PIECE)),
        headers: { "Content-Type": "application/octet-stream", "Cross-Origin-Resource-Policy": "same-origin" }
      });
    });
  }
  await page.goto(baseUrl, { waitUntil: "load" });

  const results = [];
  for (let run = 0; run < runs; run += 1) {
    const result = await page.evaluate(
      async ({ run, packCap, filePaths, halfPaths }) => {
        const { StorageClient } = await import("/packages/browser-host/src/storage-opfs/storage-client.ts");
        const { removeOpfsProject } = await import("/packages/browser-host/src/storage-opfs/opfs-directory.ts");
        const wasm = await WebAssembly.compileStreaming(fetch("/system_storage_wasm.wasm"));
        const bytes = async (name) => {
          const pieces = [];
          for (let i = 0; ; i += 1) {
            const response = await fetch(`/${name}/${i}`);
            if (response.status === 404) break;
            pieces.push(new Uint8Array(await response.arrayBuffer()));
          }
          const out = new Uint8Array(pieces.reduce((sum, p) => sum + p.length, 0));
          let at = 0;
          for (const p of pieces) {
            out.set(p, at);
            at += p.length;
          }
          return out.buffer;
        };
        const project = `bench-${Date.now()}-${run}`;
        const open = async () => {
          const started = performance.now();
          const { result, client } = await StorageClient.open({ project, wasm, packCap });
          if (client === undefined) throw new Error(`open failed: ${JSON.stringify(result)}`);
          return { client, wallMs: performance.now() - started, ...result };
        };
        await removeOpfsProject(project);

        let { client } = await open();
        const tree = await bytes("bench-tree");
        const put = await client.timed({ op: "putTree", tree }, [tree]);
        const commit = await client.timed({ op: "commit" });
        const written = await client.call({ op: "manifest" });
        const stats = await client.call({ op: "stats" });
        await client.close();

        const replay = await open();
        const replayManifest = await replay.client.call({ op: "manifest" });
        const checkpoint = await replay.client.timed({ op: "checkpoint" });
        await replay.client.close();

        const fromCheckpoint = await open();
        client = fromCheckpoint.client;
        const readAll = await client.timed({ op: "getMany", paths: filePaths });
        for (const path of halfPaths) await client.call({ op: "remove", path });
        await client.call({ op: "commit" });
        const half = await bytes("bench-half-tree");
        await client.call({ op: "putTree", tree: half }, [half]);
        await client.call({ op: "commit" });
        const packsBeforeCompact = (await client.call({ op: "stats" })).packs;
        const compact = await client.timed({ op: "compact" });
        const packsAfterCompact = (await client.call({ op: "stats" })).packs;
        await client.close();
        const afterCompact = await open();
        const compactedManifest = await afterCompact.client.call({ op: "manifest" });
        await afterCompact.client.close();
        await removeOpfsProject(project);

        const ticked = await open();
        const tickTree = await bytes("bench-tree");
        const tickPut = await ticked.client.timed({ op: "putTree", tree: tickTree, tick: true }, [tickTree]);
        const tickCommit = await ticked.client.timed({ op: "commit" });
        const tickedManifest = await ticked.client.call({ op: "manifest" });
        await ticked.client.close();
        await removeOpfsProject(project);

        const root = await (await navigator.storage.getDirectory()).getDirectoryHandle("vk-storage");
        const left = [];
        for await (const name of root.keys()) left.push(name);

        return {
          write: { putMs: put.ms, commitMs: commit.ms, files: put.value.files, bytes: put.value.bytes },
          stats,
          replay: {
            storeOpenMs: replay.timings.storeOpenMs,
            openTimings: replay.timings,
            wallMs: replay.wallMs,
            memoryDelta: replay.memoryAfterOpen - replay.memoryBeforeOpen,
            heapDelta: replay.heapAfterOpen - replay.heapBeforeOpen
          },
          checkpointMs: checkpoint.ms,
          fromCheckpoint: {
            storeOpenMs: fromCheckpoint.timings.storeOpenMs,
            openTimings: fromCheckpoint.timings,
            wallMs: fromCheckpoint.wallMs,
            memoryDelta: fromCheckpoint.memoryAfterOpen - fromCheckpoint.memoryBeforeOpen,
            heapDelta: fromCheckpoint.heapAfterOpen - fromCheckpoint.heapBeforeOpen,
            memoryAfterOpen: fromCheckpoint.memoryAfterOpen
          },
          readAll: { ms: readAll.ms, files: readAll.value.files, bytes: readAll.value.bytes },
          compact: { ms: compact.ms, retired: compact.value, packsBefore: packsBeforeCompact, packsAfter: packsAfterCompact },
          ticked: { putMs: tickPut.ms, finalCommitMs: tickCommit.ms, policyCommits: tickPut.value.commits },
          manifests: { written, replay: replayManifest, compacted: compactedManifest, ticked: tickedManifest },
          leftover: left.includes(project)
        };
      },
      { run, packCap, filePaths: files.map((file) => file.path), halfPaths: halfFiles.map((file) => file.path) }
    );
    for (const [which, manifest] of Object.entries(result.manifests)) {
      assert.deepEqual(mismatches(manifest), [], `run ${run}: ${which} manifest matches the source CRCs`);
    }
    assert.equal(result.write.files, entries.length, `run ${run}: every entry was put`);
    assert.equal(result.readAll.bytes, sourceBytes, `run ${run}: read-all returned every byte`);
    assert.equal(result.leftover, false, `run ${run}: OPFS project removed`);
    const { manifests: _manifests, ...numbers } = result;
    results.push(numbers);
  }

  const summary = (pick: (r: (typeof results)[number]) => number) => {
    const values = results.map(pick).sort((a, b) => a - b);
    const round = (n: number) => Math.round(n * 100) / 100;
    return { median: round(values[Math.floor(values.length / 2)] ?? 0), min: round(values[0] ?? 0), max: round(values.at(-1) ?? 0) };
  };
  const inodes = results[0]?.stats.inodes ?? 1;
  console.log(
    JSON.stringify(
      {
        tree: { root: treeRoot, entries: entries.length, files: files.length, bytes: sourceBytes, inodes, packCap },
        runs,
        median: {
          writeMs: summary((r) => r.write.putMs + r.write.commitMs),
          writeMBps: summary((r) => sourceBytes / 1e6 / ((r.write.putMs + r.write.commitMs) / 1000)),
          tickedWriteMs: summary((r) => r.ticked.putMs + r.ticked.finalCommitMs),
          replayStoreOpenMs: summary((r) => r.replay.storeOpenMs),
          replayWallMs: summary((r) => r.replay.wallMs),
          checkpointMs: summary((r) => r.checkpointMs),
          checkpointStoreOpenMs: summary((r) => r.fromCheckpoint.storeOpenMs),
          checkpointWallMs: summary((r) => r.fromCheckpoint.wallMs),
          readAllMs: summary((r) => r.readAll.ms),
          compactMs: summary((r) => r.compact.ms),
          heapBytesPerFileReplay: summary((r) => r.replay.heapDelta / files.length),
          heapBytesPerFileCheckpoint: summary((r) => r.fromCheckpoint.heapDelta / files.length),
          wasmMemoryGrowthPerInodeReplay: summary((r) => r.replay.memoryDelta / inodes),
          wasmMemoryGrowthPerInodeCheckpoint: summary((r) => r.fromCheckpoint.memoryDelta / inodes)
        },
        nodeMemoryDeviceBaseline: baseline,
        perRun: results
      },
      null,
      2
    )
  );
} finally {
  await browser.close();
  server.kill("SIGTERM");
}
