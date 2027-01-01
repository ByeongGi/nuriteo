/**
 * Alpine's package manager in the kernel: `apk` fetches an index and packages over the network
 * gateway, checks their signatures, installs them with what they depend on, and they are still
 * there after the machine is booted again from the same store.
 *
 * The repository is this process's, of Alpine's own pinned packages (alpine-mirror.ts), so nothing
 * here needs the internet. With `NURITEO_TEST_INTERNET=1` a package also comes from Alpine's mirror,
 * under Alpine's own index and keys.
 *
 * Needs `pnpm build:elf-fixtures`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { MessageChannel } from "node:worker_threads";

import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { alpineRoot, APK_ROOT, fetchAlpineRoot } from "../../../tooling/elf/toolchain.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { NodeGateway } from "../../browser-host/src/net/node-gateway.ts";
import { configureResolver } from "../../browser-host/src/net/resolver-config.ts";
import { alpineMirror, forgedApk } from "./alpine-mirror.ts";
import { handler, serve, temporary } from "./gateway-servers.ts";
import { asRoot, bootMachine, drain, explain, installRoot, shutdown, spawn, wait, withTimeout } from "./harness.ts";
import type { Machine } from "./harness.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const INTERNET = process.env["NURITEO_TEST_INTERNET"] === "1";
const ENV = ["PATH=/usr/sbin:/usr/bin:/sbin:/bin", "HOME=/root"];
const ALPINE = "dl-cdn.alpinelinux.org";
/** What is installed in the guest, and what those packages need. */
const INSTALLED = ["ncurses-terminfo-base", "libncursesw", "less", "tree"] as const;

const mirror = alpineMirror(fetchAlpineRoot([...APK_ROOT, ...INSTALLED]), "riscv64");
const treePath = [...mirror.files.keys()].find((file) => file.includes("/tree-")) ?? assert.fail("no tree");
/** What a mirror that lies serves under the package's name. */
const forged = forgedApk(mirror.files.get(treePath) ?? assert.fail());
const files = new Map<string, Buffer>();
for (const [file, bytes] of mirror.files) {
  files.set(`/alpine${file}`, bytes);
  files.set(`/forged${file}`, file === treePath ? forged : bytes);
}
const web = await serve(handler(files, "/nonexistent"));

const fixtures = requireElfFixtures();
const rv64 = await compileEmulator(fs.readFileSync(fixtures.emulator));
const scratch = temporary();

/** Boots from the store in `scratch`, with the gateway open to the mirror, and runs `body` as root. */
async function boot(
  body: (run: (script: string, code?: number) => Promise<string>, root: Machine, user: Machine) => Promise<void>
): Promise<void> {
  const { port1, port2 } = new MessageChannel();
  const gateway = new NodeGateway(port1 as never, {
    rules: { allow: ["198.51.100.7:80", "mirror.test:80", ...(INTERNET ? [`${ALPINE}:443`] : [])] },
    ...(INTERNET ? {} : { resolve: async (name: string) => (name === "mirror.test" ? ["198.51.100.7"] : []) }),
    route: ({ ip, port }) =>
      port === 80 ? { host: "127.0.0.1", port: web.port } : { host: Buffer.from(ip).join("."), port }
  });
  const machine = await bootMachine(undefined, [], { rv64 }, undefined, {
    network: { gateway: port2 as never },
    storage: { kind: "directory", path: path.join(scratch, "project") }
  });
  try {
    const root = await asRoot(machine);
    await configureResolver(root.shell, true);
    const run = async (script: string, code = 0): Promise<string> => {
      const child = await spawn(root, ["sh", "-c", `${script} 2>&1`], { path: "/bin/sh", env: ENV });
      const output = await withTimeout(drain(root, child.stdoutFd), 120_000, script);
      assert.deepEqual(await wait(root, child.pid), { kind: "exited", code }, `${script}\n${output}`);
      return output;
    };
    await body(run, root, machine);
  } catch (failure) {
    throw await explain(machine, failure);
  } finally {
    await shutdown(machine);
    gateway.close();
  }
}

/** Runs a program as the ordinary user, as a terminal does. */
async function asUser(user: Machine, argv: readonly string[]): Promise<string> {
  const child = await spawn(user, argv, { path: `/usr/bin/${argv[0]}`, env: ENV });
  const output = await drain(user, child.stdoutFd);
  assert.deepEqual(await wait(user, child.pid), { kind: "exited", code: 0 }, output);
  return output;
}

const TREE = "/workspace/shown\n└── inside\n\n2 directories, 0 files\n";

try {
  await boot(async (run, root, user) => {
    await installRoot(root.shell, alpineRoot(APK_ROOT));
    const busybox = await spawn(root, ["/bin/busybox", "--install", "-s"], { path: "/bin/busybox" });
    await drain(root, busybox.stdoutFd);
    await wait(root, busybox.pid);
    // The index is by a key the guest does not know yet; Alpine's own keys are there.
    await run("echo http://198.51.100.7/alpine > /etc/apk/repositories && apk add --initdb --no-network");
    assert.match(await run("apk update", 2), /UNTRUSTED signature/u);
    const key = await root.shell.openat(
      AT.AT_FDCWD,
      `/etc/apk/keys/${mirror.key.name}`,
      O.O_WRONLY | O.O_CREAT | O.O_CLOEXEC,
      0o644
    );
    await root.shell.write(key, new TextEncoder().encode(mirror.key.pem));
    await root.shell.close(key);
    await run(`wget -q -O /tmp/genuine.apk http://198.51.100.7/alpine${treePath}`);
    await run(`wget -q -O /tmp/forged.apk http://198.51.100.7/forged${treePath}`);
    assert.match(await run("apk verify /tmp/genuine.apk"), /: 0 - OK/u, "signed by Alpine");
    assert.match(await run("apk verify /tmp/forged.apk", 1), /BAD signature/u);

    await run("echo http://198.51.100.7/forged > /etc/apk/repositories");
    await run("apk update");
    assert.match(await run("apk add tree", 1), /tree-2\.1\.1-r0: BAD signature/u);
    // Nothing of it is installed: the name is still busybox's own `tree`.
    await run("apk info -e tree", 1);
    assert.equal(await run("readlink /usr/bin/tree"), "/bin/busybox\n");
    console.log("  ok apk refuses an index by an unknown key, and a package that is not the one in the index");

    // By name from here on: the repository of an operator, found through the gateway's name server.
    await run(`echo http://${INTERNET ? "198.51.100.7" : "mirror.test"}/alpine > /etc/apk/repositories`);
    assert.match(await run("apk update"), /OK: \d+ distinct packages available/u);
    const added = await run("apk add tree less");
    for (const name of ["ncurses-terminfo-base", "libncursesw", "less", "tree"])
      assert.match(added, new RegExp(`Installing ${name} `, "u"), "with what it depends on");
    await user.shell.mkdirat(AT.AT_FDCWD, "/workspace/shown", 0o755);
    await user.shell.mkdirat(AT.AT_FDCWD, "/workspace/shown/inside", 0o755);
    assert.equal(await asUser(user, ["tree", "/workspace/shown"]), TREE);
    assert.match(await run("less --version"), /^less 643 /u);
    console.log("  ok apk update, apk add with dependencies, and the programs run for the ordinary user");
  });

  await boot(async (run, _root, user) => {
    assert.equal(await asUser(user, ["tree", "/workspace/shown"]), TREE);
    assert.match(await run("apk info -e tree less"), /^tree\nless\n|^less\ntree\n/u);
    await run("apk del tree");
    await run("test ! -e /usr/bin/tree");
    console.log("  ok after another boot the packages are there, and apk removes one");

    if (INTERNET) {
      await run(
        `echo https://${ALPINE}/alpine/v3.20/main > /etc/apk/repositories && rm /etc/apk/keys/${mirror.key.name}`
      );
      await run("apk update && apk add jq");
      assert.equal(await run(`echo '{"a":[1,2]}' | jq -c .a`), "[1,2]\n");
      console.log("  ok a package from Alpine's own mirror over HTTPS, under Alpine's keys");
    }
  });
} finally {
  web.close();
  fs.rmSync(scratch, { recursive: true, force: true });
}
console.log("apk of Alpine Linux as packaged: signatures, dependencies, and packages that stay");
