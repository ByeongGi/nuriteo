import assert from "node:assert/strict";

import { createShellRuntime, createTerminalSession, ShellSyntaxError } from "../../../node-runtime/src/index.ts";
import { commandLineIncomplete, completeCommandLine } from "../../../node-runtime/src/shell/index.ts";

const shell = createShellRuntime({
  cwd: "/workspace/my app",
  env: {
    PATH: "/workspace/my app/node_modules/.bin:/bin",
    NAME: "nuriteo"
  },
  files: {
    "/workspace/my app/node_modules/.bin/hello": "#!/usr/bin/env node\nconsole.log('from-bin')\n"
  },
  commands: {
    echo({ argv }) {
      return { stdout: `${argv.slice(1).join(" ")}\n`, stderr: "", exitCode: 0 };
    },
    cat({ stdin }) {
      return { stdout: stdin, stderr: "", exitCode: 0 };
    },
    envcheck({ env, cwd }) {
      return { stdout: `${env.NAME}:${cwd}\n`, stderr: "", exitCode: 0 };
    },
    false() {
      return { stdout: "", stderr: "nope\n", exitCode: 2 };
    },
    warn() {
      return { stdout: "out\n", stderr: "err\n", exitCode: 0 };
    },
    "/bin/upper"({ stdin }) {
      return { stdout: stdin.toUpperCase(), stderr: "", exitCode: 0 };
    }
  }
});

assert.deepEqual(await shell.run("echo 'hello world' | upper"), {
  stdout: "HELLO WORLD\n",
  stderr: "",
  exitCode: 0,
  files: {
    "/workspace/my app/node_modules/.bin/hello": "#!/usr/bin/env node\nconsole.log('from-bin')\n"
  }
});

const redirected = await shell.run("echo ok > 'out file.txt'");
assert.equal(redirected.exitCode, 0);
assert.equal(redirected.stdout, "");
assert.equal(redirected.files["/workspace/my app/out file.txt"], "ok\n");

const env = await shell.run("envcheck");
assert.equal(env.stdout, "nuriteo:/workspace/my app\n");

const failed = await shell.run("false && echo skipped");
assert.equal(failed.exitCode, 2);
assert.equal(failed.stdout, "");
assert.equal(failed.stderr, "nope\n");

const sh = await shell.run('sh -c "echo nested"');
assert.equal(sh.stdout, "nested\n");

const outputChunks = [];
const pipedOutput = await shell.run("echo 'stream me' | upper", {
  onOutput(chunk) {
    outputChunks.push(chunk);
  }
});
assert.equal(pipedOutput.stdout, "STREAM ME\n");
assert.deepEqual(outputChunks, [{ stream: "stdout", data: "STREAM ME\n" }]);

const nestedOutputChunks = [];
const nestedOutput = await shell.run('sh -c "echo nested-output"', {
  onOutput(chunk) {
    nestedOutputChunks.push(chunk);
  }
});
assert.equal(nestedOutput.stdout, "nested-output\n");
assert.deepEqual(nestedOutputChunks, [{ stream: "stdout", data: "nested-output\n" }]);

const bin = await shell.run("hello");
assert.equal(bin.stdout, "from-bin\n");

const recovered = await shell.run("false || echo recovered");
assert.equal(recovered.exitCode, 0);
assert.equal(recovered.stdout, "recovered\n");
assert.equal(recovered.stderr, "nope\n");
const skippedOr = await shell.run("echo ok || echo nope");
assert.equal(skippedOr.exitCode, 0);
assert.equal(skippedOr.stdout, "ok\n");
const chainedOr = await shell.run("false && echo skipped || echo recovered");
assert.equal(chainedOr.exitCode, 0);
assert.equal(chainedOr.stdout, "recovered\n");
assert.equal(chainedOr.stderr, "nope\n");
const pipeFallback = await shell.run("false | echo hi || echo recovered");
assert.equal(pipeFallback.exitCode, 0);
assert.equal(pipeFallback.stdout, "recovered\n");
const marked = createShellRuntime({
  commands: {
    echo({ argv }) {
      return { stdout: `${argv.slice(1).join(" ")}\n`, stderr: "", exitCode: 0 };
    },
    cat() {
      return { stdout: "cat\n", stderr: "", exitCode: 0 };
    }
  }
});
const skippedPipe = await marked.run("echo kept || echo skipped | cat");
assert.equal(skippedPipe.exitCode, 0);
assert.equal(skippedPipe.stdout, "kept\n");
const listed = await shell.run("echo one; echo two");
assert.equal(listed.exitCode, 0);
assert.equal(listed.stdout, "one\ntwo\n");
const listedAfterFailure = await shell.run("false; echo after");
assert.equal(listedAfterFailure.exitCode, 0);
assert.equal(listedAfterFailure.stdout, "after\n");
assert.equal(listedAfterFailure.stderr, "nope\n");
const listedFailure = await shell.run("echo one; false");
assert.equal(listedFailure.exitCode, 2);
assert.equal(listedFailure.stdout, "one\n");
assert.equal(listedFailure.stderr, "nope\n");
const listedPipe = await marked.run("echo one; echo two | cat");
assert.equal(listedPipe.exitCode, 0);
assert.equal(listedPipe.stdout, "one\ncat\n");
const skippedThenList = await marked.run("echo kept || echo skipped | cat; echo later | cat");
assert.equal(skippedThenList.exitCode, 0);
assert.equal(skippedThenList.stdout, "kept\ncat\n");
const failedPipeThenList = await shell.run("false | echo hi; echo after");
assert.equal(failedPipeThenList.exitCode, 0);
assert.equal(failedPipeThenList.stdout, "after\n");
assert.equal(failedPipeThenList.stderr, "nope\n");
console.log(
  `shell or operator pipeOr=${JSON.stringify(pipeFallback.stdout)} pipeOrExit=${pipeFallback.exitCode} skippedPipe=${JSON.stringify(skippedPipe.stdout)} skippedPipeExit=${skippedPipe.exitCode}`
);
console.log(
  `shell command list listed=${JSON.stringify(listed.stdout)} listedExit=${listed.exitCode} afterFailure=${JSON.stringify(listedAfterFailure.stdout)} afterFailureExit=${listedAfterFailure.exitCode} listedPipe=${JSON.stringify(listedPipe.stdout)} skippedThenList=${JSON.stringify(skippedThenList.stdout)} failedPipeThenList=${JSON.stringify(failedPipeThenList.stdout)}`
);
// Syntax the terminal shell still does not run keeps its diagnostic code.
for (const command of [
  "echo $((1 + 2))",
  "( echo sub )",
  "{ echo block; }",
  "echo ${NAME:-fallback}",
  "echo hi 3> fd3"
]) {
  await assert.rejects(
    () => shell.run(command),
    (error) =>
      error instanceof ShellSyntaxError &&
      error.code === "ERR_NURITEO_UNSUPPORTED_SHELL_SYNTAX" &&
      /unsupported shell syntax/.test(error.message),
    command
  );
}

// Command substitution and variables.
assert.equal((await shell.run("echo $(echo inner) and `echo tick`")).stdout, "inner and tick\n");
assert.equal((await shell.run("echo \"[$(echo 'a  b')]\" [$(echo 'a  b')]")).stdout, "[a  b] [a b]\n");
assert.equal((await shell.run("echo $(echo $(echo nested))")).stdout, "nested\n");
assert.equal(
  (await shell.run("echo $NAME ${NAME} '$NAME' \"$NAME\" \\$NAME")).stdout,
  "nuriteo nuriteo $NAME nuriteo $NAME\n"
);
assert.equal((await shell.run("false; echo $?")).stdout, "2\n");
const substitutedCd = await shell.run("echo $(cd /workspace; envcheck) $(envcheck)");
assert.equal(
  substitutedCd.stdout,
  "nuriteo:/workspace nuriteo:/workspace/my app\n",
  "a cd inside $(...) stays in the substitution"
);
assert.equal((await shell.run("GREETING=hi; echo $GREETING")).stdout, "hi\n");
assert.equal((await shell.run("NAME=temporary envcheck; echo $NAME")).stdout, "temporary:/workspace/my app\nnuriteo\n");
const missingCommand = await shell.run("no-such-command || echo fallback");
assert.equal(missingCommand.stdout, "fallback\n");
assert.equal(missingCommand.stderr, "sh: no-such-command: command not found\n");

// Redirections.
await shell.run("echo one > log.txt; echo two >> log.txt");
assert.equal(shell.files.get("/workspace/my app/log.txt"), "one\ntwo\n");
assert.equal((await shell.run("cat < log.txt | upper")).stdout, "ONE\nTWO\n");
const missingInput = await shell.run("cat < missing.txt; echo after");
assert.equal(missingInput.stdout, "after\n");
assert.equal(missingInput.stderr, "sh: missing.txt: No such file or directory\n");
const merged = await shell.run("warn 2>&1 | upper");
assert.equal(merged.stdout, "OUT\nERR\n");
assert.equal(merged.stderr, "");
const piped = await shell.run("warn | upper");
assert.equal(piped.stdout, "OUT\n");
assert.equal(piped.stderr, "err\n");
await shell.run("false > both.txt 2>&1; false 2> err.txt; false &> all.txt; echo more &>> all.txt");
assert.equal(shell.files.get("/workspace/my app/both.txt"), "nope\n");
assert.equal(shell.files.get("/workspace/my app/err.txt"), "nope\n");
assert.equal(shell.files.get("/workspace/my app/all.txt"), "nope\nmore\n");
const order = await shell.run("false 2>&1 > order.txt");
assert.equal(order.stdout, "nope\n", "2>&1 before > sends stderr where stdout went first, the terminal, as in sh");
assert.equal(shell.files.get("/workspace/my app/order.txt"), "");
assert.equal((await shell.run("echo warn >&2")).stderr, "warn\n");
assert.equal((await shell.run('cat <<< "$NAME here"')).stdout, "nuriteo here\n");
const outside = await shell.run("echo nope > /etc/outside.txt");
assert.equal(outside.exitCode, 0, "no filesystem root: the shell keeps the file");
const rooted = createShellRuntime({
  cwd: "/workspace/app",
  filesystemRoot: "/workspace/app",
  commands: { echo: ({ argv }) => ({ stdout: `${argv.slice(1).join(" ")}\n`, stderr: "", exitCode: 0 }) }
});
const escaped = await rooted.run("echo nope > ../escape.txt");
assert.equal(escaped.exitCode, 1);
assert.equal(escaped.stderr, "sh: ../escape.txt: Permission denied\n");

// Here-documents: expanded, quoted delimiters, <<- tab stripping, and commands after the body.
assert.equal(
  (await shell.run("cat <<EOF\nhello $NAME\n$(echo sub) `echo tick`\nEOF")).stdout,
  "hello nuriteo\nsub tick\n"
);
assert.equal((await shell.run("cat <<'EOF'\nkept $NAME $(echo no)\nEOF")).stdout, "kept $NAME $(echo no)\n");
assert.equal((await shell.run('cat <<"END"\n`not run`\nEND')).stdout, "`not run`\n");
assert.equal((await shell.run("cat <<-EOF\n\t\tindented\n\tEOF")).stdout, "indented\n");
assert.equal((await shell.run("cat <<EOF | upper\nshout\nEOF\necho after")).stdout, "SHOUT\nafter\n");
assert.equal((await shell.run("cat <<A; cat <<B\nfirst\nA\nsecond\nB")).stdout, "first\nsecond\n");

assert.equal(commandLineIncomplete("cat <<EOF"), true);
assert.equal(commandLineIncomplete("cat <<EOF\nbody"), true);
assert.equal(commandLineIncomplete("cat <<EOF\nbody\nEOF"), false);
assert.equal(commandLineIncomplete("echo 'open"), true);
assert.equal(commandLineIncomplete('echo "$(echo'), true);
assert.equal(commandLineIncomplete("echo ok |"), true);
assert.equal(commandLineIncomplete("echo ok &&"), true);
assert.equal(commandLineIncomplete("echo ok \\"), true);
assert.equal(commandLineIncomplete("echo ok &"), false);
assert.equal(commandLineIncomplete("echo $((1))"), false, "unsupported syntax is an error, not more input");
assert.equal((await shell.run("echo ok |\nupper")).stdout, "OK\n");
assert.equal((await shell.run("echo a \\\nb")).stdout, "a b\n");
assert.equal((await shell.run("echo keep # a comment")).stdout, "keep\n");

// history lists what the terminal passes in.
const historyRun = await shell.run("history; history 1 | upper", { history: ["echo a", "echo b"] });
assert.equal(historyRun.stdout, "    1  echo a\n    2  echo b\n    2  ECHO B\n");
console.log(`shell grammar substitution=${JSON.stringify(substitutedCd.stdout)} heredoc ok redirections ok`);

// Tab completion.
const completion = {
  cwd: "/workspace/app",
  commands: ["echo", "envcheck", "npm", "pnpm"],
  paths: [
    "/workspace/app/package.json",
    "/workspace/app/src/main.ts",
    "/workspace/app/src/menu.ts",
    "/workspace/app/scripts/build.js",
    "/workspace/app/.env"
  ],
  scripts: ["dev", "build:web", "build:server"]
};
assert.deepEqual(completeCommandLine("ec", completion), { replace: 2, candidates: ["echo "] });
assert.deepEqual(completeCommandLine("echo hi | env", completion), { replace: 3, candidates: ["envcheck "] });
assert.deepEqual(
  completeCommandLine("hist", completion),
  { replace: 4, candidates: ["history "] },
  "builtins complete too"
);
assert.deepEqual(completeCommandLine("cat s", completion), { replace: 1, candidates: ["scripts/", "src/"] });
assert.deepEqual(completeCommandLine("cat src/ma", completion), { replace: 6, candidates: ["src/main.ts "] });
assert.deepEqual(completeCommandLine("cat src/m", completion), {
  replace: 5,
  candidates: ["src/main.ts", "src/menu.ts"]
});
assert.deepEqual(completeCommandLine("cat .e", completion), { replace: 2, candidates: [".env "] });
assert.deepEqual(completeCommandLine("cat ../app/scr", completion), { replace: 10, candidates: ["../app/scripts/"] });
assert.deepEqual(completeCommandLine("npm run d", completion), { replace: 1, candidates: ["dev "] });
assert.deepEqual(completeCommandLine("npm run build", completion), {
  replace: 5,
  candidates: ["build:server", "build:web"]
});
assert.deepEqual(completeCommandLine("pnpm bu", completion), { replace: 2, candidates: ["build:server", "build:web"] });
assert.deepEqual(completeCommandLine("pnpm ad", completion), { replace: 2, candidates: ["add "] });
assert.deepEqual(completeCommandLine("npm i", completion), { replace: 1, candidates: ["init", "install"] });
assert.equal((await shell.run("echo '$() & ; ||'")).stdout, "$() & ; ||\n");
assert.equal((await shell.run("echo 'value;not-an-operator'")).stdout, "value;not-an-operator\n");

assert.equal((await shell.run("echo marker > src/keep")).exitCode, 0);
await shell.run("cd packages/../src");
await shell.run("export MODE=development");
assert.equal(shell.cwd, "/workspace/my app/src");
assert.equal(shell.env.MODE, "development");

const chunks = [];
const terminal = createTerminalSession({
  now: (() => {
    let tick = 1000;
    return () => {
      tick += 10;
      return tick;
    };
  })(),
  onChunk(chunk) {
    chunks.push(chunk);
  },
  commands: {
    echo({ argv }) {
      return { stdout: `${argv.slice(1).join(" ")}\n`, stderr: "", exitCode: 0 };
    },
    wait({ signal }) {
      return new Promise((resolve) => {
        signal?.addEventListener("abort", () => resolve({ stdout: "", stderr: "stopped\n", exitCode: 130 }), {
          once: true
        });
      });
    },
    streamonly({ output }) {
      output?.({ stream: "stdout", data: "first\n" });
      output?.({ stream: "stderr", data: "second\n" });
      return { stdout: "", stderr: "", exitCode: 0 };
    }
  }
});

const terminalRun = await terminal.run("echo terminal");
assert.equal(terminalRun.stdout, "terminal\n");
assert.equal(terminalRun.entry.command, "echo terminal");
assert.equal(terminalRun.entry.status, "completed");
assert.equal(terminalRun.entry.exitCode, 0);
assert.deepEqual(terminal.history(), ["echo terminal"]);
assert.equal(terminal.transcript()[0].stdout, "terminal\n");
assert.deepEqual(chunks, [{ entryId: 1, stream: "stdout", data: "terminal\n" }]);

const streamOnlyRun = await terminal.run("streamonly");
assert.equal(streamOnlyRun.entry.stdout, "first\n");
assert.equal(streamOnlyRun.entry.stderr, "second\n");

const pendingRun = terminal.run("wait");
assert.equal(terminal.activeEntry?.command, "wait");
assert.equal(terminal.cancel(), true);
const cancelledRun = await pendingRun;
assert.equal(cancelledRun.exitCode, 130);
assert.equal(cancelledRun.entry.status, "cancelled");
assert.equal(terminal.activeEntry, null);

const pendingRestartRun = terminal.run("wait");
assert.equal(terminal.activeEntry?.command, "wait");
terminal.restart();
const restartedRun = await pendingRestartRun;
assert.equal(restartedRun.entry.status, "cancelled");
const afterRestartRun = await terminal.run("echo after-restart");
assert.equal(afterRestartRun.stdout, "after-restart\n");
assert.equal(afterRestartRun.entry.status, "completed");

const controls = [];
const interactive = createTerminalSession({
  cwd: "/workspace/one",
  env: { SESSION: "one" },
  commands: {
    interactive({ terminal, signal }) {
      return new Promise((resolve) => {
        const stopInput = terminal.onInput((data) => controls.push(["input", data]));
        const stopResize = terminal.onResize((size) => controls.push(["resize", size]));
        signal.addEventListener(
          "abort",
          () => {
            controls.push(["signal", signal.reason]);
            stopInput();
            stopResize();
            resolve({ stdout: "", stderr: "interrupted\n", exitCode: 130 });
          },
          { once: true }
        );
      });
    }
  }
});
const interactiveRun = interactive.run("interactive");
assert.equal(interactive.write("hello\n"), true);
assert.deepEqual(interactive.resize(132, 40), { cols: 132, rows: 40 });
assert.equal(interactive.signal("SIGINT"), true);
await interactiveRun;
assert.deepEqual(controls, [
  ["input", "hello\n"],
  ["resize", { cols: 132, rows: 40 }],
  ["signal", "SIGINT"]
]);
assert.deepEqual(interactive.snapshot().size, { cols: 132, rows: 40 });

const terminated = createTerminalSession({
  commands: {
    wait({ signal }) {
      return new Promise((resolve) =>
        signal.addEventListener("abort", () => resolve({ stdout: "", stderr: "", exitCode: 0 }), { once: true })
      );
    }
  }
});
const terminatedRun = terminated.run("wait");
terminated.signal("SIGTERM");
assert.equal((await terminatedRun).exitCode, 143);

const isolated = createTerminalSession({ cwd: "/workspace/two", env: { SESSION: "two" } });
await isolated.run("cd child");
await isolated.run("export FLAG=yes");
assert.equal(isolated.snapshot().cwd, "/workspace/two/child");
assert.equal(isolated.snapshot().env.FLAG, "yes");
assert.equal(interactive.snapshot().cwd, "/workspace/one");
assert.equal(interactive.snapshot().env.FLAG, undefined);

const bounded = createTerminalSession({
  maxInputChunkBytes: 4,
  maxOutputBytes: 8,
  commands: {
    flood({ terminal, signal }) {
      terminal?.onInput(() => undefined);
      return new Promise((resolve) =>
        signal?.addEventListener(
          "abort",
          () =>
            resolve({
              stdout: "1234567890",
              stderr: "",
              exitCode: 130
            }),
          { once: true }
        )
      );
    }
  }
});
const boundedRun = bounded.run("flood");
assert.equal(bounded.write("1234"), true);
assert.equal(bounded.write("12345"), false);
bounded.cancel();
const boundedResult = await boundedRun;
assert.equal(new TextEncoder().encode(boundedResult.stdout).byteLength, 8);
assert.equal(boundedResult.outputTruncatedBytes, 9);
assert.equal(boundedResult.entry.outputTruncatedBytes, 9);

// Background jobs: cmd &, jobs, fg, bg, kill %n, wait, and job output after the run returned.
const jobChunks = [];
const gates = new Map();
const jobShell = createTerminalSession({
  onChunk(chunk) {
    jobChunks.push(chunk);
  },
  commands: {
    echo({ argv }) {
      return { stdout: `${argv.slice(1).join(" ")}\n`, stderr: "", exitCode: 0 };
    },
    slow({ argv, signal }) {
      return new Promise((resolve) => {
        gates.set(argv[1], (code = 0) => resolve({ stdout: `${argv[1]} done\n`, stderr: "", exitCode: code }));
        signal?.addEventListener("abort", () => resolve({ stdout: "", stderr: "", exitCode: 130 }), { once: true });
      });
    }
  }
});
const settle = () => new Promise((resolve) => setImmediate(resolve));
const startedJob = await jobShell.run("slow one &");
assert.equal(startedJob.exitCode, 0);
assert.equal(startedJob.stderr, "[1] 1000\n");
assert.deepEqual(
  jobShell.jobs().map((job) => [job.id, job.pid, job.command, job.state]),
  [[1, 1000, "slow one", "running"]]
);
assert.equal(
  (await jobShell.run("echo foreground; echo $!")).stdout,
  "foreground\n1000\n",
  "the prompt is free while the job runs"
);
await jobShell.run("slow two &");
assert.equal(
  (await jobShell.run("jobs")).stdout,
  "[1]-  Running                 slow one &\n[2]+  Running                 slow two &\n"
);
assert.equal((await jobShell.run("jobs -p")).stdout, "1000\n1001\n");
assert.equal((await jobShell.run("bg %1")).stderr, "bg: job 1 already in background\n");
gates.get("one")();
await settle();
assert.ok(
  jobChunks.some(
    (chunk) => chunk.entryId === startedJob.entry.id && chunk.stream === "stdout" && chunk.data === "one done\n"
  ),
  "job output reaches the terminal after its run returned"
);
assert.ok(
  jobChunks.some((chunk) => chunk.stream === "stderr" && chunk.data === "[1]+  Done  slow one\n"),
  JSON.stringify(jobChunks)
);
assert.deepEqual(
  jobShell.jobs().map((job) => job.id),
  [2]
);

const foregrounded = jobShell.run("fg %2");
await settle();
gates.get("two")(3);
const foregroundResult = await foregrounded;
assert.equal(foregroundResult.stdout, "slow two\n");
assert.equal(foregroundResult.exitCode, 3, "fg waits for the job and takes its exit code");
assert.equal(
  jobChunks.some((chunk) => /Done.*slow two|Exit.*slow two/.test(chunk.data)),
  false,
  "a job fg waited for is not reported again"
);

await jobShell.run("slow three &");
const killed = await jobShell.run("kill %1");
assert.equal(killed.exitCode, 0);
await settle();
assert.ok(jobChunks.some((chunk) => chunk.data === "[1]+  Terminated  slow three\n"));
assert.equal((await jobShell.run("kill %7")).stderr, "kill: %7: no such job\n");
assert.equal((await jobShell.run("fg")).stderr, "fg: current: no such job\n");

await jobShell.run("slow four &");
const interruptedFg = jobShell.run("fg");
await settle();
jobShell.cancel();
assert.equal((await interruptedFg).exitCode, 130, "^C while fg waits interrupts the job");
await settle();
assert.deepEqual(jobShell.jobs(), []);

await jobShell.run("slow five &");
const waited = jobShell.run("wait");
await settle();
gates.get("five")(4);
assert.equal((await waited).exitCode, 4);

await jobShell.run("cd elsewhere &");
await settle();
assert.equal(jobShell.snapshot().cwd, "/workspace", "a cd in a background job stays in the job");
await jobShell.run("slow six &");
assert.equal(jobShell.kill(), true, "closing the terminal kills its jobs");
await settle();
assert.deepEqual(jobShell.jobs(), []);
console.log(`shell jobs chunks=${jobChunks.length} fgExit=${foregroundResult.exitCode}`);

console.log("node shell test ok");
