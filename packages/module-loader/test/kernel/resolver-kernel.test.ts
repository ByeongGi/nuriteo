/**
 * The resolver over the real wasm kernel's filesystem through the async syscall client: the
 * fixture tree is copied into the kernel (symlinks included) and every fixture pair must
 * resolve as host Node resolves the same tree on the host, paths aside.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AsyncClient, attachChannel, ERRNO, SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { asyncSys } from "../../../protocol/src/sys/index.ts";
import type { AsyncSys } from "../../../protocol/src/sys/index.ts";
import { bootKernel, shutdown } from "../../../browser-host/test/kernel/harness.ts";
import { asyncKernelFs } from "../../src/kernel-fs.ts";
import { Resolver } from "../../src/resolver/resolver.ts";
import { check } from "../report.ts";
import { askNode, compare, format, NODE_DEFAULT_CONDITIONS } from "../resolver/differential.ts";
import { buildFixture, fixturePairs } from "../resolver/fixture-tree.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const GUEST_ROOT = "/workspace/resolve";
const GUEST_CWD = "/workspace/cwd";

async function copyTree(sys: AsyncSys, host: string, guest: string): Promise<number> {
  let entries = 0;
  try {
    await sys.mkdirat(AT.AT_FDCWD, guest, 0o755);
  } catch (error) {
    if (!(error instanceof SyscallError && error.errno === ERRNO.EEXIST)) throw error;
  }
  for (const entry of fs.readdirSync(host, { withFileTypes: true })) {
    const from = path.join(host, entry.name);
    const to = `${guest}/${entry.name}`;
    entries += 1;
    if (entry.isSymbolicLink()) await sys.symlinkat(fs.readlinkSync(from), AT.AT_FDCWD, to);
    else if (entry.isDirectory()) entries += await copyTree(sys, from, to);
    else {
      const fd = await sys.openat(AT.AT_FDCWD, to, O.O_CREAT | O.O_WRONLY | O.O_TRUNC, 0o644);
      await sys.write(fd, new Uint8Array(fs.readFileSync(from)));
      await sys.close(fd);
    }
  }
  return entries;
}

const hostRoot = buildFixture();
const hostCwd = fs.mkdtempSync(path.join(os.tmpdir(), "vk-cwd-"));
const kernel = await bootKernel();
try {
  const sys = asyncSys(new AsyncClient(attachChannel((await kernel.client.spawn()).endpoint)));
  const copied = await copyTree(sys, hostRoot, GUEST_ROOT);
  await sys.mkdirat(AT.AT_FDCWD, GUEST_CWD, 0o755);
  const hostPairs = fixturePairs(hostRoot);
  // The fixture's parent directory differs too (a temp dir on the host, /workspace in the kernel); requests that leave the root name it.
  const neutral = (value: unknown, root: string) =>
    JSON.parse(JSON.stringify(value).replaceAll(root, "<root>").replaceAll(path.dirname(root), "<parent>"));
  const node = askNode(hostPairs, hostCwd).map((answer) => neutral(answer, hostRoot));
  const resolver = new Resolver({ conditions: NODE_DEFAULT_CONDITIONS, substitutions: null, cwd: GUEST_CWD });
  const files = asyncKernelFs(sys);
  const ours = [];
  for (const pair of hostPairs) {
    const guestPair = { ...pair, parent: pair.parent.replace(hostRoot, GUEST_ROOT) };
    ours.push(neutral(format(guestPair, await resolver.resolveAsync(guestPair, files)), GUEST_ROOT));
  }
  const mismatches = compare(hostPairs, node, ours);
  assert.deepEqual(mismatches, [], "the kernel filesystem resolves as the host does");
  check(
    `kernel filesystem: ${hostPairs.length} fixture pairs over ${copied} copied entries resolve as host Node, through ${resolver.stats.fsRequests} async syscalls`
  );
} finally {
  await shutdown(kernel);
  fs.rmSync(hostRoot, { recursive: true, force: true });
  fs.rmSync(hostCwd, { recursive: true, force: true });
}
