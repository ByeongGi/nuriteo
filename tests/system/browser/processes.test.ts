import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";

import { findElfFixtures, TEST_INTERPRETER } from "../../fixtures/elf/build.ts";
import { findGit } from "../../fixtures/wali-git/build.ts";
import { findLibcProbe } from "../../fixtures/wali-libc/build.ts";
import { findRustProbe } from "../../fixtures/wali-rust/build.ts";
import { findProbe as findWaliProbe } from "../../fixtures/wali-probe/build.ts";
import { buildProbe } from "../../fixtures/wasi-probe/build.ts";

const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!fs.existsSync(chromePath)) throw new Error(`Chrome not found at ${chromePath}`);
const wasmPath = new URL("../../../target/wasm32-unknown-unknown/release/kernel_wasm.wasm", import.meta.url);
if (!fs.existsSync(wasmPath)) throw new Error(`${wasmPath.pathname} is missing; run pnpm build:kernel-wasm`);
const probePath = buildProbe().wasm;
/** The WALI probe, when `pnpm build:wali-probe` has built it; CI builds it before this test. */
const waliPath = findWaliProbe();
/** The probe linked against wali-musl, built by the same command. */
const libcPath = findLibcProbe()?.wasm;
/** git and the Rust probe built for WALI, when `pnpm build:wali-git` and `pnpm build:wali-rust` have run. */
const gitPath = findGit();
const rustPath = findRustProbe()?.wasm;
/** riscv64 Linux programs and the CPU emulator that runs them, when `pnpm build:elf-fixtures` has run. */
const elf = findElfFixtures();
const RUNS = Number(process.env["RUNS"] ?? "5");
const SPAWNS = Number(process.env["SPAWNS"] ?? "60");
/** A site path for the process runner; defaults to the unbundled test entry. */
const RUNNER_ENTRY = process.env["RUNNER_ENTRY"] ?? "/packages/process-runtime/test/process-worker.ts";

const server = spawn(process.execPath, [new URL("../../fixtures/runtime-lab/server.ts", import.meta.url).pathname], {
  env: { ...process.env, PORT: "0" },
  stdio: ["ignore", "pipe", "inherit"]
});
const [line] = await once(server.stdout, "data");
const baseUrl = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
if (!baseUrl) throw new Error(`could not parse runtime-lab URL from ${line}`);
const browser = await chromium.launch({ headless: true, executablePath: chromePath });

try {
  const page = await browser.newPage();
  page.on("pageerror", (error) => console.error("page error:", error));
  if (process.env["TRACE"] === "1") page.on("console", (message) => console.log("page:", message.text()));
  await page.route("**/kernel_wasm.wasm", (route) =>
    route.fulfill({
      body: fs.readFileSync(wasmPath),
      headers: { "Content-Type": "application/wasm", "Cross-Origin-Resource-Policy": "same-origin" }
    })
  );
  await page.route("**/probe.wasm", (route) =>
    route.fulfill({
      body: fs.readFileSync(probePath),
      headers: { "Content-Type": "application/wasm", "Cross-Origin-Resource-Policy": "same-origin" }
    })
  );
  await page.route("**/wali-probe.wasm", (route) =>
    route.fulfill({
      body: waliPath === undefined ? "" : fs.readFileSync(waliPath),
      headers: { "Content-Type": "application/wasm", "Cross-Origin-Resource-Policy": "same-origin" }
    })
  );
  await page.route("**/wali-libc-probe.wasm", (route) =>
    route.fulfill({
      body: libcPath === undefined ? "" : fs.readFileSync(libcPath),
      headers: { "Content-Type": "application/wasm", "Cross-Origin-Resource-Policy": "same-origin" }
    })
  );
  for (const [name, file] of [
    ["wali-git.wasm", gitPath],
    ["wali-rust-probe.wasm", rustPath],
    ["rv64-emu.wasm", elf?.emulator],
    ["elf-busybox.wasm", elf?.busybox],
    ["elf-probe.wasm", elf?.dynamicProbe],
    ["elf-musl.wasm", elf?.musl],
    ["elf-threads.wasm", elf?.threads]
  ] as const) {
    await page.route(`**/${name}`, (route) =>
      route.fulfill({
        body: file === undefined ? "" : fs.readFileSync(file),
        headers: { "Content-Type": "application/wasm", "Cross-Origin-Resource-Policy": "same-origin" }
      })
    );
  }
  await page.goto(baseUrl, { waitUntil: "load" });
  const result = await page.evaluate(
    async ({ runs, spawns, entry, wali, libc, git, rust, elf, interpreter }) => {
      const { KernelWorkerClient } = await import("/packages/browser-host/src/kernel/kernel-worker-client.ts");
      const { AsyncClient, attachChannel } = await import("/packages/protocol/src/kernel-channel/index.ts");
      const { asyncSys, waitStatus } = await import("/packages/protocol/src/sys/index.ts");
      const { SYSCALL_FLAGS } = await import("/packages/protocol/src/syscall-abi.ts");
      const { BIN, PROGRAMS } = await import("/packages/process-runtime/test/programs.ts");
      const { compileEmulator } = await import("/packages/browser-host/src/kernel/cpu-emulator.ts");
      const { sampleSpawns, summarize } = await import("/packages/process-runtime/test/spawn-bench.ts");
      const { open: O, at: AT, signal: SIG } = SYSCALL_FLAGS;
      const decoder = new TextDecoder();

      const boot = async () => {
        const kernelWorker = new Worker("/packages/browser-host/src/kernel/kernel-worker.ts", { type: "module" });
        const client = new KernelWorkerClient({
          postMessage: (command) => kernelWorker.postMessage(command),
          onMessage: (listener) => kernelWorker.addEventListener("message", (event) => listener(event.data))
        });
        await client.boot(await WebAssembly.compileStreaming(fetch("/kernel_wasm.wasm")), {
          runner: {
            entry: new URL(entry, location.href).href,
            programs: [...PROGRAMS.keys()],
            // The CPU emulator, compiled once here and handed to every runner.
            ...(elf
              ? {
                  shared: {
                    rv64: await compileEmulator(new Uint8Array(await (await fetch("/rv64-emu.wasm")).arrayBuffer()))
                  }
                }
              : {})
          }
        });
        const opened = await client.spawn();
        const shell = asyncSys(new AsyncClient(attachChannel(opened.endpoint)));
        const reader = asyncSys(new AsyncClient(attachChannel((await client.thread(opened.task)).endpoint)));
        for (let fd = 0; fd < 3; fd += 1) await shell.openat(AT.AT_FDCWD, "/dev/null", O.O_RDWR, 0);
        return { kernelWorker, client, shell, reader };
      };
      const drain = async (reader, fd) => {
        let text = "";
        for (let chunk = await reader.read(fd, 4096); chunk.byteLength > 0; chunk = await reader.read(fd, 4096))
          text += decoder.decode(chunk.slice());
        return text;
      };

      const { kernelWorker, client, shell, reader } = await boot();
      const [pipeRead, pipeWrite] = await shell.pipe2(O.O_CLOEXEC);
      const [outRead, outWrite] = await shell.pipe2(O.O_CLOEXEC);
      const echo = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/echo`, {
        argv: ["echo", "in", "chrome"],
        actions: [{ kind: "dup2", from: pipeWrite, to: 1 }]
      });
      const cat = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/cat`, {
        argv: ["cat"],
        actions: [
          { kind: "dup2", from: pipeRead, to: 0 },
          { kind: "dup2", from: outWrite, to: 1 }
        ]
      });
      for (const fd of [pipeRead, pipeWrite, outWrite]) await shell.close(fd);
      const piped = await drain(reader, outRead);
      const statuses = [
        waitStatus((await reader.wait4(echo, 0)).wstatus),
        waitStatus((await reader.wait4(cat, 0)).wstatus)
      ];

      const [sigRead, sigWrite] = await shell.pipe2(O.O_CLOEXEC);
      const [inRead, inWrite] = await shell.pipe2(O.O_CLOEXEC);
      const survivor = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/survive`, {
        argv: ["survive"],
        actions: [
          { kind: "dup2", from: sigWrite, to: 1 },
          { kind: "dup2", from: inRead, to: 0 }
        ]
      });
      await shell.close(sigWrite);
      await shell.close(inRead);
      let seen = "";
      while (!seen.includes("ready\n")) seen += decoder.decode((await reader.read(sigRead, 4096)).slice());
      await shell.kill(survivor, SIG.SIGTERM);
      while (!seen.includes("caught")) seen += decoder.decode((await reader.read(sigRead, 4096)).slice());
      await shell.write(inWrite, new TextEncoder().encode("bye\n"));
      await shell.close(inWrite);
      seen += await drain(reader, sigRead);
      const survived = waitStatus((await reader.wait4(survivor, 0)).wstatus);

      const [treeRead, treeWrite] = await shell.pipe2(O.O_CLOEXEC);
      const tree = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/tree`, {
        argv: ["tree", "2", "4"],
        actions: [{ kind: "dup2", from: treeWrite, to: 1 }]
      });
      await shell.close(treeWrite);
      const treeCount = (await drain(reader, treeRead)).trim();
      await reader.wait4(tree, 0);
      const residue = async () => {
        const [read, write] = await shell.pipe2(O.O_CLOEXEC);
        const pid = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/residue`, {
          argv: ["residue"],
          actions: [{ kind: "dup2", from: write, to: 1 }]
        });
        await shell.close(write);
        const text = await drain(reader, read);
        await shell.close(read);
        return { text, status: waitStatus((await reader.wait4(pid, 0)).wstatus) };
      };
      const residues = [];
      for (let round = 0; round < 3; round += 1) residues.push(await residue());
      residues.push(...(await Promise.all(Array.from({ length: 50 }, residue))));

      // A WASI command: `echo | probe upper` through a pipe, then one that spins until SIGINT.
      const probeBytes = new Uint8Array(await (await fetch("/probe.wasm")).arrayBuffer());
      const probeFd = await shell.openat(AT.AT_FDCWD, "/workspace/probe.wasm", O.O_WRONLY | O.O_CREAT, 0o755);
      for (let rest = probeBytes; rest.byteLength > 0;)
        rest = rest.subarray(await shell.write(probeFd, rest.subarray(0, 1 << 19)));
      await shell.close(probeFd);
      const [wasmInRead, wasmInWrite] = await shell.pipe2(O.O_CLOEXEC);
      const [wasmOutRead, wasmOutWrite] = await shell.pipe2(O.O_CLOEXEC);
      const feeder = await shell.nuriteo_spawn(AT.AT_FDCWD, `${BIN}/echo`, {
        argv: ["echo", "wasm", "in", "chrome"],
        actions: [{ kind: "dup2", from: wasmInWrite, to: 1 }]
      });
      const upper = await shell.nuriteo_spawn(AT.AT_FDCWD, "/workspace/probe.wasm", {
        argv: ["probe", "upper"],
        actions: [
          { kind: "dup2", from: wasmInRead, to: 0 },
          { kind: "dup2", from: wasmOutWrite, to: 1 },
          { kind: "dup2", from: wasmOutWrite, to: 2 }
        ]
      });
      for (const fd of [wasmInRead, wasmInWrite, wasmOutWrite]) await shell.close(fd);
      const wasmPiped = await drain(reader, wasmOutRead);
      await reader.wait4(feeder, 0);
      const wasmStatus = waitStatus((await reader.wait4(upper, 0)).wstatus);
      const [spinRead, spinWrite] = await shell.pipe2(O.O_CLOEXEC);
      const spinner = await shell.nuriteo_spawn(AT.AT_FDCWD, "/workspace/probe.wasm", {
        argv: ["probe", "spin"],
        actions: [{ kind: "dup2", from: spinWrite, to: 1 }]
      });
      await shell.close(spinWrite);
      let spinning = "";
      while (!spinning.includes("spinning\n")) spinning += decoder.decode((await reader.read(spinRead, 4096)).slice());
      await shell.kill(spinner, SIG.SIGINT);
      const spinStatus = waitStatus((await reader.wait4(spinner, 0)).wstatus);
      // A WALI program: its memory is shared and grows under mmap, and a handler runs from the table.
      const waliRuns: { text: string; status: unknown }[] = [];
      if (wali) {
        const waliBytes = new Uint8Array(await (await fetch("/wali-probe.wasm")).arrayBuffer());
        const waliFd = await shell.openat(AT.AT_FDCWD, "/workspace/wali-probe.wasm", O.O_WRONLY | O.O_CREAT, 0o755);
        await shell.write(waliFd, waliBytes);
        await shell.close(waliFd);
        const notesFd = await shell.openat(AT.AT_FDCWD, "/workspace/wali-notes.txt", O.O_WRONLY | O.O_CREAT, 0o644);
        await shell.write(notesFd, new TextEncoder().encode("notes in chrome\n"));
        await shell.close(notesFd);
        await shell.chdir("/workspace");
        for (const argv of [
          ["probe", "env"],
          ["probe", "mem", "wali-notes.txt"],
          ["probe", "signal"]
        ]) {
          const [waliRead, waliWrite] = await shell.pipe2(O.O_CLOEXEC);
          const pid = await shell.nuriteo_spawn(AT.AT_FDCWD, "/workspace/wali-probe.wasm", {
            argv,
            envp: ["WHERE=chrome"],
            actions: [{ kind: "dup2", from: waliWrite, to: 1 }]
          });
          await shell.close(waliWrite);
          const text = await drain(reader, waliRead);
          waliRuns.push({ text, status: waitStatus((await reader.wait4(pid, 0)).wstatus) });
        }
      }
      // A program linked against libc: longjmp is a wasm exception, and posix_spawn starts children.
      const libcRuns: { text: string; status: unknown }[] = [];
      if (libc) {
        const libcBytes = new Uint8Array(await (await fetch("/wali-libc-probe.wasm")).arrayBuffer());
        const libcFd = await shell.openat(AT.AT_FDCWD, "/workspace/libc-probe.wasm", O.O_WRONLY | O.O_CREAT, 0o755);
        for (let rest = libcBytes; rest.byteLength > 0;) {
          rest = rest.subarray(await shell.write(libcFd, rest.subarray(0, 1 << 19)));
        }
        await shell.close(libcFd);
        const notesFd = await shell.openat(AT.AT_FDCWD, "/workspace/notes.txt", O.O_WRONLY | O.O_CREAT, 0o644);
        await shell.write(notesFd, new TextEncoder().encode("notes in chrome\n"));
        await shell.close(notesFd);
        await shell.chdir("/workspace");
        for (const argv of [
          ["probe", "jump"],
          ["probe", "spawn", "/workspace/libc-probe.wasm"],
          ["probe", "fork", "/workspace/libc-probe.wasm"],
          ["probe", "threads"]
        ]) {
          const [libcRead, libcWrite] = await shell.pipe2(O.O_CLOEXEC);
          const pid = await shell.nuriteo_spawn(AT.AT_FDCWD, "/workspace/libc-probe.wasm", {
            argv,
            envp: ["WHERE=chrome"],
            actions: [{ kind: "dup2", from: libcWrite, to: 1 }]
          });
          await shell.close(libcWrite);
          const text = await drain(reader, libcRead);
          libcRuns.push({ text, status: waitStatus((await reader.wait4(pid, 0)).wstatus) });
        }
      }
      // Larger programs built for WALI: git over its pack protocol, and Rust's standard library.
      const install = async (url: string, path: string): Promise<void> => {
        const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
        const fd = await shell.openat(AT.AT_FDCWD, path, O.O_WRONLY | O.O_CREAT, 0o755);
        for (let rest = bytes; rest.byteLength > 0;) {
          rest = rest.subarray(await shell.write(fd, rest.subarray(0, 1 << 19)));
        }
        await shell.close(fd);
      };
      const capture = async (
        path: string,
        argv: string[],
        envp: string[]
      ): Promise<{ text: string; status: unknown }> => {
        const [read, write] = await shell.pipe2(O.O_CLOEXEC);
        const pid = await shell.nuriteo_spawn(AT.AT_FDCWD, path, {
          argv,
          envp,
          actions: [
            { kind: "dup2", from: write, to: 1 },
            { kind: "dup2", from: write, to: 2 }
          ]
        });
        await shell.close(write);
        const text = await drain(reader, read);
        return { text, status: waitStatus((await reader.wait4(pid, 0)).wstatus) };
      };
      let gitRun: { text: string; status: unknown } | undefined;
      if (git) {
        await shell.mkdirat(AT.AT_FDCWD, "/home/user/bin", 0o755);
        await shell.mkdirat(AT.AT_FDCWD, "/home/user/templates", 0o755);
        await install("/wali-git.wasm", "/home/user/bin/git");
        for (const name of ["git-upload-pack", "git-receive-pack"]) {
          await shell.symlinkat("git", AT.AT_FDCWD, `/home/user/bin/${name}`);
        }
        const script = [
          "mkdir /workspace/g && cd /workspace/g && git init -q -b main",
          "echo one > a.txt && git add . && git commit -q -m first",
          'git clone -q "file://$PWD" ../wire',
          "git clone -q --bare . ../bare.git",
          "echo two >> a.txt && git commit -q -am second",
          "git push -q ../bare.git main && git -C ../bare.git log --format=%s main",
          "git -C ../wire pull -q && git -C ../wire log --format=%s && cat ../wire/a.txt",
          "git fsck && git status --short && echo clean"
        ].join(" && ");
        gitRun = await capture(
          "/bin/sh",
          ["sh", "-c", script],
          [
            "HOME=/home/user",
            "PATH=/home/user/bin:/usr/bin:/bin",
            "GIT_TEMPLATE_DIR=/home/user/templates",
            "GIT_CONFIG_NOSYSTEM=1",
            "GIT_CONFIG_GLOBAL=/dev/null",
            "GIT_AUTHOR_NAME=Probe",
            "GIT_AUTHOR_EMAIL=probe@example.com",
            "GIT_COMMITTER_NAME=Probe",
            "GIT_COMMITTER_EMAIL=probe@example.com"
          ]
        );
      }
      const rustRuns: { text: string; status: unknown }[] = [];
      if (rust) {
        await install("/wali-rust-probe.wasm", "/workspace/rust-probe.wasm");
        await shell.chdir("/workspace");
        for (const argv of [
          ["rust-probe", "files"],
          ["rust-probe", "threads"],
          ["rust-probe", "spawn", "/workspace/rust-probe.wasm"]
        ]) {
          rustRuns.push(await capture("/workspace/rust-probe.wasm", argv, ["HOME=/home/user"]));
        }
      }
      // riscv64 Linux binaries through the CPU emulator: Alpine's busybox as a shell that forks
      // and execs, and a program the dynamic linker loads.
      const elfRuns: { text: string; status: unknown }[] = [];
      if (elf) {
        await shell.mkdirat(AT.AT_FDCWD, "/home/user/rv", 0o755);
        await install("/elf-busybox.wasm", "/home/user/rv/busybox");
        for (const applet of ["sh", "seq", "sort", "tr", "md5sum", "uname"]) {
          await shell.symlinkat("busybox", AT.AT_FDCWD, `/home/user/rv/${applet}`);
        }
        await install("/elf-musl.wasm", interpreter);
        await install("/elf-probe.wasm", "/home/user/rv/probe");
        const script = [
          "uname -m",
          "seq 1 2000 | sort -rn | tr '\\n' ' ' | md5sum",
          '(exit 3) || echo "subshell $?"',
          "trap 'echo got TERM' TERM; kill -TERM $$",
          'echo "captured $(echo inner | tr a-z A-Z)"'
        ].join("; ");
        elfRuns.push(await capture("/home/user/rv/sh", ["sh", "-c", script], ["PATH=/home/user/rv"]));
        elfRuns.push(await capture("/home/user/rv/probe", ["probe", "format"], []));
        elfRuns.push(await capture("/home/user/rv/probe", ["probe", "threads"], []));
        // Long enough for the translators of four threads to merge their units, which the process reports.
        await install("/elf-threads.wasm", "/home/user/rv/threads");
        elfRuns.push(await capture("/home/user/rv/threads", ["threads", "work"], ["NURITEO_TRANSLATOR_REPORT=1"]));
        elfRuns.push(await capture("/home/user/rv/threads", ["threads", "farmem"], []));
      }
      const snapshot = await client.processes();
      kernelWorker.terminate();

      const bench = [];
      for (let run = 0; run < runs; run += 1) {
        const machine = await boot();
        await sampleSpawns(machine.shell, machine.reader, 5);
        bench.push(summarize(await sampleSpawns(machine.shell, machine.reader, spawns)));
        machine.kernelWorker.terminate();
      }
      return {
        isolated: globalThis.crossOriginIsolated,
        piped,
        statuses,
        seen,
        survived,
        treeCount,
        residues,
        wasmPiped,
        wasmStatus,
        spinStatus,
        waliRuns,
        libcRuns,
        gitRun,
        rustRuns,
        elfRuns,
        snapshot,
        bench
      };
    },
    {
      runs: RUNS,
      spawns: SPAWNS,
      entry: RUNNER_ENTRY,
      wali: waliPath !== undefined,
      libc: libcPath !== undefined,
      git: gitPath !== undefined,
      rust: rustPath !== undefined,
      elf: elf !== undefined,
      interpreter: TEST_INTERPRETER
    }
  );

  assert.equal(result.isolated, true);
  assert.equal(result.piped, "in chrome\n", "echo | cat across two process workers nested in the kernel worker");
  assert.deepEqual(result.statuses, [
    { kind: "exited", code: 0 },
    { kind: "exited", code: 0 }
  ]);
  assert.ok(
    result.seen.includes("caught 15\n") && result.seen.includes("read bye\n"),
    `the SIGTERM handler ran and the process went on: ${JSON.stringify(result.seen)}`
  );
  assert.deepEqual(result.survived, { kind: "exited", code: 0 });
  assert.equal(result.treeCount, "21", "a tree of 21 processes");
  assert.equal(result.residues.length, 53);
  for (const { text, status } of result.residues) {
    assert.equal(text, "undefined\n", "a pooled worker runs one process: none sees a global another left");
    assert.deepEqual(status, { kind: "exited", code: 0 });
  }
  assert.equal(
    result.wasmPiped,
    "WASM IN CHROME\n",
    "echo | probe.wasm upper: a WASI command reads a pipe and writes one"
  );
  assert.deepEqual(result.wasmStatus, { kind: "exited", code: 0 });
  assert.deepEqual(
    result.spinStatus,
    { kind: "signaled", signal: 2, core: false },
    "SIGINT ends a wasm program that makes no system call"
  );
  if (waliPath !== undefined) {
    const [env, mem, signal] = result.waliRuns;
    assert.deepEqual(
      env,
      { text: "WHERE=chrome\n", status: { kind: "exited", code: 0 } },
      "a WALI program reads its environment"
    );
    assert.match(
      mem?.text ?? "",
      /^mapped 1\nfresh pages are zero 1\n[^]*mremap kept the data 1\n[^]*file mapping notes in chrome\n/u
    );
    assert.deepEqual(mem?.status, { kind: "exited", code: 0 }, "mmap grows a shared wasm memory in Chrome");
    assert.match(
      signal?.text ?? "",
      /^sigaction 0\nold handler is default 1\nhandler 10\nkill 0\ntaken 10\n[^]*dying\n$/u
    );
    assert.deepEqual(
      signal?.status,
      { kind: "signaled", signal: 15, core: false },
      "a WALI handler runs, then SIGTERM's default action"
    );
  }
  if (libcPath !== undefined) {
    const [jump, spawned, forked, threads] = result.libcRuns;
    assert.match(
      jump?.text ?? "",
      /^setjmp 0 on round 0\nsetjmp 10 on round 1\n[^]*out of the handler 2 times, still blocked 0\n/u,
      "longjmp unwinds by a wasm exception in Chrome"
    );
    assert.deepEqual(jump?.status, { kind: "exited", code: 0 });
    assert.match(
      spawned?.text ?? "",
      /^from\na child\ninherited stdout: reaped ours 1, exit 0\n[^]*abort: reaped ours 1, signal 6\n[^]*through a pipe: NOTES IN CHROME\n[^]*by name on PATH: reaped ours 1, exit 0\n/u,
      "a libc program spawns children in Chrome"
    );
    assert.deepEqual(spawned?.status, { kind: "exited", code: 0 });
    assert.match(
      forked?.text ?? "",
      /^from\nfork's child\nexec: a pid 1, reaped ours 1, exit 0\n[^]*failed exec: told 4 No such file or directory, exit 127\n[^]*no exec: exited 1 with 5\n[^]*vfork and execlp: exit 0\n$/u,
      "fork and exec in Chrome"
    );
    assert.deepEqual(forked?.status, { kind: "exited", code: 0 });
    assert.match(
      threads?.text ?? "",
      /^thread 1 returned 11\n[^]*counter 80000, the main thread's own 7\nin turn: abcd\nechoed to a thread\n$/u,
      "threads of a libc program in Chrome"
    );
    assert.deepEqual(threads?.status, { kind: "exited", code: 0 });
  }
  if (gitPath !== undefined) {
    assert.equal(
      result.gitRun?.text,
      "second\nfirst\nsecond\nfirst\none\ntwo\nclean\n",
      "git commits, clones over file://, pushes and pulls in Chrome"
    );
    assert.deepEqual(result.gitRun?.status, { kind: "exited", code: 0 });
  }
  if (rustPath !== undefined) {
    const [files, threads, spawned] = result.rustRuns;
    assert.match(
      files?.text ?? "",
      /^file true len 16\n\["b.txt", "deep"\]\nwritten by rust\n[^]*gone true\n$/u,
      "Rust's std::fs in Chrome"
    );
    assert.equal(
      threads?.text,
      "returned [10, 20, 30, 40], total 100000\nreceived [0, 1, 4, 9, 16]\n",
      "Rust threads in Chrome"
    );
    assert.match(
      spawned?.text ?? "",
      /^output "from\\na child\\n" Some\(0\)\npiped "THROUGH PIPES\\n" Some\(0\)\nstatus Some\(7\)\n/u,
      "Rust's std::process::Command in Chrome"
    );
    for (const run of result.rustRuns) assert.deepEqual(run.status, { kind: "exited", code: 0 });
  }
  if (elf !== undefined) {
    const [script, dynamic, threads, work, far] = result.elfRuns;
    const sorted = `${Array.from({ length: 2000 }, (_, index) => 2000 - index).join(" ")} `;
    const digest = crypto.createHash("md5").update(sorted).digest("hex");
    assert.equal(
      script?.text,
      `riscv64\n${digest}  -\nsubshell 3\ngot TERM\ncaptured INNER\n`,
      "Alpine's riscv64 busybox forks, execs, pipes and takes a signal in Chrome"
    );
    assert.deepEqual(script?.status, { kind: "exited", code: 0 });
    const host = spawnSync(elf.native, ["format"], { encoding: "utf8" });
    assert.equal(dynamic?.text, host.stdout + host.stderr, "a dynamically linked riscv64 program in Chrome");
    assert.deepEqual(dynamic?.status, { kind: "exited", code: 0 });
    const hostThreads = spawnSync(elf.native, ["threads"], { encoding: "utf8" });
    assert.equal(threads?.text, hostThreads.stdout + hostThreads.stderr, "threads of a riscv64 program in Chrome");
    assert.deepEqual(threads?.status, { kind: "exited", code: 0 });
    const hostWork = spawnSync(elf.threadsNative, ["work"], { encoding: "utf8" });
    const report = /^translator: (\d+) merges\n$/m.exec(work?.text ?? "");
    assert.ok(report, `no report of the translator in Chrome: ${JSON.stringify(work?.text)}`);
    assert.equal(work?.text.replace(report[0], ""), hostWork.stdout, "threads that work in Chrome");
    assert.ok(Number(report[1]) > 0, "no translated units were merged in Chrome");
    assert.deepEqual(work?.status, { kind: "exited", code: 0 });
    console.log(`riscv64 threads merged their translated units in Chrome (${report[1]} merges)`);
    // The memory grew while a second thread used it, which its engine is told of by an interrupt.
    assert.match(
      far?.text ?? "",
      /^pieces of 256 MiB mapped: 8\npages right in both threads: 32, failed calls: 0\na child has them too: yes\n/u,
      "a riscv64 program's memory grows past 1 GiB in Chrome"
    );
    assert.deepEqual(far?.status, { kind: "exited", code: 0 });
  }
  assert.deepEqual(
    result.snapshot.processes.map((process) => process.runner),
    [false],
    "only the shell is left"
  );
  assert.equal(result.snapshot.runners, 0, "every worker was terminated");
  console.log(
    "processes browser smoke ok: pipeline, SIGTERM handler, 21-process tree, a WASI command on a pipe and under SIGINT, no global left between pooled workers alone or in a burst of 50, no worker left"
  );
  result.bench.forEach((summary, index) => {
    const fields = Object.entries(summary).map(
      ([key, { median, p99 }]) => `${key} ${median.toFixed(2)}/${p99.toFixed(2)}`
    );
    console.log(`chrome run ${index + 1} (${SPAWNS} spawns, median/p99 ms): ${fields.join(", ")}`);
  });
} finally {
  await browser.close();
  server.kill("SIGTERM");
}
