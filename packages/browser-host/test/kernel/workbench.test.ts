// The workbench a product page holds, on a kernel in worker threads: an interactive shell on a
// PTY driven as xterm drives it (typing, resize, ^C, paste, hangup), file access from the page
// process, and a recursive watch that reports what processes change.
import assert from "node:assert/strict";

import { bootMachine, shutdown } from "../../../process-runtime/test/harness.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { KernelWorkbench } from "../../src/kernel/workbench.ts";
import type { KernelTerminal } from "../../src/kernel/workbench.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const ROOT = "/workspace/app";
const { inotify: IN } = SYSCALL_FLAGS;
let checks = 0;
const check = (name: string): void => {
  checks += 1;
  console.log(`  ok ${name}`);
};

/** The terminal's output as one string, and a wait for text to appear after a mark. */
function screen(terminal: KernelTerminal): {
  text: () => string;
  mark: () => number;
  until: (needle: string | RegExp, from?: number, ms?: number) => Promise<string>;
} {
  let text = "";
  const waiters = new Set<() => void>();
  terminal.onOutput((bytes) => {
    text += decoder.decode(bytes, { stream: true });
    for (const wake of waiters) wake();
  });
  return {
    text: () => text,
    mark: () => text.length,
    until: (needle, from = 0, ms = 15_000) =>
      new Promise((resolve, reject) => {
        const test = () => {
          const seen = text.slice(from);
          if (typeof needle === "string" ? seen.includes(needle) : needle.test(seen)) {
            waiters.delete(test);
            clearTimeout(timer);
            resolve(seen);
          }
        };
        const timer = setTimeout(() => {
          waiters.delete(test);
          reject(new Error(`${needle} never appeared; the screen showed ${JSON.stringify(text.slice(from))}`));
        }, ms);
        waiters.add(test);
        test();
      })
  };
}

const machine = await bootMachine();
const workbench = await KernelWorkbench.attach(machine.client, {
  died: machine.client.died,
  terminate: () => undefined
});
try {
  await workbench.writeFile(`${ROOT}/src/main.js`, encoder.encode("console.log('hi')\n"));
  assert.equal(
    decoder.decode((await workbench.readFile(`${ROOT}/src/main.js`)) ?? new Uint8Array()),
    "console.log('hi')\n"
  );
  assert.equal(await workbench.readFile(`${ROOT}/missing.txt`), null);
  await workbench.writeFile(`${ROOT}/node_modules/dep/index.js`, encoder.encode("module.exports = 1\n"));
  const big = new Uint8Array(3 << 20).map((_, index) => index % 251);
  await workbench.writeFile(`${ROOT}/big.bin`, big);
  assert.deepEqual(
    await workbench.readFile(`${ROOT}/big.bin`),
    big,
    "a file larger than one channel reply reads back whole"
  );
  check("writeFile creates parents, readFile returns bytes (3 MiB too) or null");

  // An editor's save. Vite reads the file at the first change it hears of and drops one that
  // follows within milliseconds: that change must be the only one.
  const saved = `${ROOT}/src/main.js`;
  const lengths: number[] = [];
  const stopSaved = await machine.client.watch(saved, IN.IN_MODIFY, () => {
    void workbench.readFile(saved).then((bytes) => lengths.push(bytes?.byteLength ?? -1));
  });
  const texts = ["console.log('a longer line than before')\n", "short\n", "console.log('hi')\n"];
  for (const [index, text] of texts.entries()) {
    await workbench.writeFile(saved, encoder.encode(text));
    for (let waited = 0; lengths.length <= index; waited += 10) {
      assert.ok(waited < 5_000, `save ${index} was not reported`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  // Whatever else was told of a save came before a later one's.
  await stopSaved();
  assert.deepEqual(
    lengths,
    texts.map((text) => text.length),
    "a watcher hears of a save once and finds all of it"
  );
  check("writeFile is one change to a watcher, which never finds the file empty");

  assert.deepEqual(
    (await workbench.listTree(ROOT, (name) => name === "node_modules"))
      .map((entry) => `${entry.kind}:${entry.path}`)
      .sort(),
    ["file:big.bin", "directory:src", "file:src/main.js"].sort()
  );
  check("listTree walks the tree and skips the named directories");

  const changed = new Set<string>();
  const stopWatch = await workbench.watchTree(
    ROOT,
    (name) => name === "node_modules",
    (path) => changed.add(path)
  );

  const terminal = await workbench.openTerminal({
    cols: 80,
    rows: 24,
    cwd: ROOT,
    env: ["PATH=/usr/bin:/bin", "HOME=/tmp", "HISTFILE=/dev/null", "PS1=READY$ "]
  });
  const view = screen(terminal);
  await view.until("READY$ ");
  check("an interactive shell prints its prompt on the PTY");

  let mark = view.mark();
  terminal.input("ls src\r");
  await view.until(/main\.js[\s\S]*READY\$ /, mark);
  check("typed input runs a command and its output comes back");

  mark = view.mark();
  terminal.input(
    "mkdir -p out/deep && echo built > out/deep/x.txt && mv big.bin moved.bin && rm src/main.js && echo done\r"
  );
  await view.until(/\r\ndone\r\n/, mark);
  for (
    let waited = 0;
    !(
      changed.has("out/deep/x.txt") &&
      changed.has("moved.bin") &&
      changed.has("big.bin") &&
      changed.has("src/main.js")
    );
    waited += 50
  ) {
    assert.ok(waited < 5_000, `watch reported ${[...changed].join(", ")}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  check("watchTree reports a file in a new nested directory, both names of a rename, and a removal");

  changed.clear();
  terminal.input("echo inside > node_modules/dep/extra.js\r");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(![...changed].some((path) => path.startsWith("node_modules")), "node_modules is not watched");
  check("a skipped directory reports nothing");

  mark = view.mark();
  terminal.resize({ cols: 100, rows: 30 });
  terminal.input("echo size $COLUMNS x $LINES\r");
  await view.until("size 100 x 30", mark);
  check("a resize reaches the shell as SIGWINCH");

  mark = view.mark();
  terminal.input("echo 'first line\r");
  terminal.input("second line'\r");
  await view.until(/first line\r\nsecond line/, mark);
  check("a multi-line paste arrives as typed");

  mark = view.mark();
  terminal.input("sleep 30\r");
  await new Promise((resolve) => setTimeout(resolve, 300));
  terminal.input("\x03");
  await view.until("READY$ ", mark + 1);
  mark = view.mark();
  terminal.input("echo status $?\r");
  await view.until("status 130", mark);
  check("^C ends the foreground job and the shell survives");

  mark = view.mark();
  terminal.input("cat\r");
  await new Promise((resolve) => setTimeout(resolve, 300));
  terminal.input("\x1a");
  await view.until(/Stopped\s+cat/, mark);
  terminal.input("kill -9 %1\r");
  await view.until("READY$ ", view.mark());
  check("^Z stops the foreground job");

  await terminal.close();
  assert.deepEqual(
    await terminal.exited,
    { kind: "signaled", signal: 1, core: false },
    "the shell dies of SIGHUP on hangup, as bash does"
  );
  check("closing the terminal hangs up the shell");

  await stopWatch();
  const counts = await workbench.processCount();
  assert.equal(counts.processes, 2, "only the harness's and the workbench's own page processes remain");
  check("no process is left after the terminal closes");
} finally {
  await shutdown(machine);
}
console.log(`workbench test ok (${checks} checks)`);
