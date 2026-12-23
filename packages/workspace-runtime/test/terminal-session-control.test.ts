import assert from "node:assert/strict";

import {
  createPreviewShellSession,
  createPreviewWorkflowController
} from "../../../packages/workspace-runtime/src/index.ts";
import { createMemoryOpfs, createProjectWorkspaceStore } from "../../../packages/browser-host/src/index.ts";
import { readWorkspacePackageScript } from "../../../packages/workspace-runtime/src/package-script.ts";

const controller = createPreviewWorkflowController();
await controller.runShellCommand("cd projects/one", "terminal-one");
await controller.runShellCommand("export COLOR=blue", "terminal-one");
const first = await controller.runShellCommand("pwd", "terminal-one");
const second = await controller.runShellCommand("pwd", "terminal-two");
const empty = await controller.runShellCommand("   ", "terminal-two");
assert.equal(first.entry.cwd, "/workspace/app/projects/one");
assert.equal(first.stdout, "/workspace/app/projects/one\n");
assert.equal(second.entry.cwd, "/workspace/app");
assert.equal(empty.entry.cwd, "/workspace/app");
assert.equal(empty.exitCode, 0);
assert.equal(controller.closeShell("terminal-one"), true);
const restarted = await controller.runShellCommand("pwd", "terminal-one");
assert.equal(restarted.stdout, "/workspace/app\n");

const chunks = [];
await controller.runShellCommand("echo streamed", "terminal-one", (chunk) => chunks.push(chunk));
assert.deepEqual(chunks, [{ stream: "stdout", data: "streamed\n" }]);
assert.equal(controller.closeShell("terminal-one"), true);
assert.equal(controller.closeShell("terminal-one"), false);
assert.deepEqual(controller.listShellProcesses(), []);
assert.equal(controller.closeShell("terminal-two"), true);

const historyRun = await controller.runShellCommand("history", "terminal-three", undefined, { history: ["ls", "pwd"] });
assert.equal(historyRun.stdout, "    1  ls\n    2  pwd\n");
assert.deepEqual(controller.completeShell("np", "terminal-three"), { replace: 2, candidates: ["npm "] });
assert.equal(controller.shellInputContinues("echo 'open", "terminal-three"), true);
const backgroundChunks = [];
const background = await controller.runShellCommand("sh -c 'echo later' &", "terminal-three", (chunk) =>
  backgroundChunks.push(chunk)
);
assert.match(background.stderr, /^\[1\] \d+\n$/);
await new Promise((resolve) => setTimeout(resolve, 10));
assert.ok(
  backgroundChunks.some((chunk) => chunk.data === "later\n"),
  `a job writes to the terminal after its run returned: ${JSON.stringify(backgroundChunks)}`
);
assert.ok(backgroundChunks.some((chunk) => /\[1\]\+ {2}Done {2}sh -c 'echo later'/.test(chunk.data)));
assert.equal(controller.closeShell("terminal-three"), true);

const calls = [];
const shell = createPreviewShellSession({
  getCwd: () => "/workspace/app",
  getProject: () => null,
  install: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
  runScript: async (name, args = []) => {
    calls.push([name, args]);
    return { stdout: `${name}\n`, stderr: "", exitCode: 0 };
  },
  restartDev: async (args = []) => {
    calls.push(["restart", args]);
    return { stdout: "restart\n", stderr: "", exitCode: 0 };
  }
});
await shell.run("pnpm run dev -- --host 0.0.0.0");
await shell.run("npm run build -- --watch");
assert.deepEqual(calls, [
  ["dev", ["--", "--host", "0.0.0.0"]],
  ["build", ["--", "--watch"]]
]);

const project = createProjectWorkspaceStore({
  projectId: "terminal-project",
  root: "/workspace/app",
  opfs: createMemoryOpfs()
});
project.writeText("src/App.tsx", "export default function App() {\n  return <main>Hello</main>;\n}\n");
project.writeText(".env", "MODE=development\n");
const projectShell = createPreviewShellSession({
  getCwd: () => project.root,
  getProject: () => project,
  install: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
  runScript: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
  restartDev: async () => ({ stdout: "", stderr: "", exitCode: 0 })
});
await projectShell.run("cd src");
assert.equal((await projectShell.run("pwd")).stdout, "/workspace/app/src\n");
assert.equal((await projectShell.run("ls -la")).stdout, "App.tsx\n");
assert.equal((await projectShell.run("grep -n return App.tsx")).stdout, "2:  return <main>Hello</main>;\n");
assert.equal((await projectShell.run("cat App.tsx | grep Hello")).stdout, "  return <main>Hello</main>;\n");
assert.equal((await projectShell.run("find . -name '*.tsx'")).stdout, "./App.tsx\n");
assert.equal((await projectShell.run("cp App.tsx App.copy.tsx")).exitCode, 0);
assert.equal(project.readText("src/App.copy.tsx"), project.readText("src/App.tsx"));
assert.equal((await projectShell.run("printf 'created\\n' > generated.txt")).exitCode, 0);
assert.equal(project.readText("src/generated.txt"), "created\n");
assert.deepEqual(projectShell.complete("cat App.c"), { replace: 5, candidates: ["App.copy.tsx "] });
assert.deepEqual(projectShell.complete("cat App"), { replace: 3, candidates: ["App.copy.tsx", "App.tsx"] });
assert.deepEqual(projectShell.complete("gre"), { replace: 3, candidates: ["grep "] });
assert.deepEqual(projectShell.complete("ls ../s"), { replace: 4, candidates: ["../src/"] });
assert.equal(projectShell.continues("cat <<EOF > notes.txt"), true);
assert.equal(projectShell.continues("cat <<EOF > notes.txt\nbody\nEOF"), false);
assert.equal((await projectShell.run("cat <<EOF > notes.txt\nin $(pwd)\nEOF")).exitCode, 0);
assert.equal((await projectShell.run("echo more >> notes.txt")).exitCode, 0);
assert.equal(project.readText("src/notes.txt"), "in /workspace/app/src\nmore\n");
assert.equal((await projectShell.run("cat < notes.txt | grep more")).stdout, "more\n");
assert.equal((await projectShell.run('echo "$(cat notes.txt | grep in)"')).stdout, "in /workspace/app/src\n");
assert.equal((await projectShell.run("ls ../../")).exitCode, 1);
assert.equal((await projectShell.run("cd ../../")).exitCode, 1);
assert.equal((await projectShell.run("pwd")).stdout, "/workspace/app/src\n");
const skippedOr = await projectShell.run("echo kept || echo skipped");
assert.equal(skippedOr.exitCode, 0);
assert.equal(skippedOr.stdout, "kept\n");
const recoveredOr = await projectShell.run("ls ../../ || echo recovered");
assert.equal(recoveredOr.exitCode, 0);
assert.equal(recoveredOr.stdout, "recovered\n");
assert.match(recoveredOr.stderr, /Permission denied/);
const chainedOr = await projectShell.run("ls ../../ && echo skipped || echo recovered");
assert.equal(chainedOr.exitCode, 0);
assert.equal(chainedOr.stdout, "recovered\n");
assert.match(chainedOr.stderr, /Permission denied/);
const pipeOr = await projectShell.run("ls ../../ | echo hi || echo recovered");
assert.equal(pipeOr.exitCode, 0);
assert.equal(pipeOr.stdout, "recovered\n");
const skippedPipe = await projectShell.run("echo kept || echo skipped | cat");
assert.equal(skippedPipe.exitCode, 0);
assert.equal(skippedPipe.stdout, "kept\n");
assert.equal(skippedPipe.stderr, "");
const listed = await projectShell.run("echo one; echo two");
assert.equal(listed.exitCode, 0);
assert.equal(listed.stdout, "one\ntwo\n");
const listedAfterFailure = await projectShell.run("ls ../../; echo after");
assert.equal(listedAfterFailure.exitCode, 0);
assert.equal(listedAfterFailure.stdout, "after\n");
assert.match(listedAfterFailure.stderr, /Permission denied/);
const listedPipe = await projectShell.run("echo one; echo two | cat");
assert.equal(listedPipe.exitCode, 0);
assert.equal(listedPipe.stdout, "one\ntwo\n");
const skippedThenList = await projectShell.run("echo kept || echo skipped | cat; echo later | cat");
assert.equal(skippedThenList.exitCode, 0);
assert.equal(skippedThenList.stdout, "kept\nlater\n");
const failedPipeThenList = await projectShell.run("ls ../../ | echo hi; echo after");
assert.equal(failedPipeThenList.exitCode, 0);
assert.equal(failedPipeThenList.stdout, "after\n");
console.log(
  `shell or operator skipped=${JSON.stringify(skippedOr.stdout)} recovered=${JSON.stringify(recoveredOr.stdout)} recoveredExit=${recoveredOr.exitCode} chained=${JSON.stringify(chainedOr.stdout)} pipeOr=${JSON.stringify(pipeOr.stdout)} pipeOrExit=${pipeOr.exitCode} skippedPipe=${JSON.stringify(skippedPipe.stdout)} skippedPipeExit=${skippedPipe.exitCode}`
);
console.log(
  `shell command list listed=${JSON.stringify(listed.stdout)} listedExit=${listed.exitCode} afterFailure=${JSON.stringify(listedAfterFailure.stdout)} afterFailureExit=${listedAfterFailure.exitCode} listedPipe=${JSON.stringify(listedPipe.stdout)} skippedThenList=${JSON.stringify(skippedThenList.stdout)} failedPipeThenList=${JSON.stringify(failedPipeThenList.stdout)}`
);

const scriptController = createPreviewWorkflowController();
scriptController.loadViteReactTemplate();
const scriptSnapshot = scriptController.getSnapshot();
const packageJson = JSON.parse(scriptSnapshot.project!.readText("package.json"));
packageJson.scripts.check = "node scripts/check.cjs";
packageJson.scripts.chain = "node scripts/pre.cjs && node scripts/post.cjs";
packageJson.scripts.pipe = "node scripts/emit.cjs | node scripts/upper.cjs > piped.txt";
packageJson.scripts.serve = "vite --host 0.0.0.0";
packageJson.scripts.bundle = "vite build";
scriptController.saveTextFile("package.json", `${JSON.stringify(packageJson, null, 2)}\n`);
scriptController.createTextFile(
  "scripts/check.cjs",
  "const fs = require('node:fs');\nfs.writeFileSync('generated.txt', process.argv[2]);\nconsole.log('script:' + process.argv[2]);\n"
);
scriptController.createTextFile(
  "scripts/pre.cjs",
  "const fs = require('node:fs');\nfs.writeFileSync('chain.txt', 'pre');\nconsole.log('pre');\n"
);
scriptController.createTextFile(
  "scripts/post.cjs",
  "const fs = require('node:fs');\nfs.appendFileSync('chain.txt', ':' + process.argv[2]);\nconsole.log('post:' + process.argv[2]);\n"
);
scriptController.createTextFile("scripts/emit.cjs", "process.stdout.write('pipeline');\n");
scriptController.createTextFile(
  "scripts/upper.cjs",
  "let value = '';\nprocess.stdin.on('data', (chunk) => { value += chunk; });\nprocess.stdin.on('end', () => process.stdout.write(value.toUpperCase()));\n"
);
assert.equal((await scriptController.runShellCommand("pnpm install", "script-terminal")).exitCode, 0);
const scriptResult = await scriptController.runShellCommand("pnpm run check -- alpha", "script-terminal");
assert.equal(scriptResult.exitCode, 0, scriptResult.stderr);
assert.equal(scriptResult.stdout, "script:alpha\n");
assert.equal(scriptController.getSnapshot().project!.readText("generated.txt"), "alpha");
const redirectedFile = await scriptController.runShellCommand(
  "printf 'body { color: red; }\\n' > src/terminal-preview.css",
  "script-terminal"
);
assert.equal(redirectedFile.exitCode, 0, redirectedFile.stderr);
assert.equal(
  scriptController.getSnapshot().workflow!.workspace.readText("/workspace/app/src/terminal-preview.css"),
  "body { color: red; }\n"
);
assert.equal(
  (await scriptController.runShellCommand("mv src/terminal-preview.css src/terminal-renamed.css", "script-terminal"))
    .exitCode,
  0
);
assert.throws(
  () => scriptController.getSnapshot().workflow!.workspace.readText("/workspace/app/src/terminal-preview.css"),
  /No such file/u
);
assert.equal((await scriptController.runShellCommand("rm src/terminal-renamed.css", "script-terminal")).exitCode, 0);
assert.throws(
  () => scriptController.getSnapshot().workflow!.workspace.readText("/workspace/app/src/terminal-renamed.css"),
  /No such file/u
);
const chainResult = await scriptController.runShellCommand("pnpm run chain -- browser", "script-terminal");
assert.equal(chainResult.exitCode, 0, chainResult.stderr);
assert.equal(chainResult.stdout, "pre\npost:browser\n");
assert.equal(scriptController.getSnapshot().project!.readText("chain.txt"), "pre:browser");
const pipeResult = await scriptController.runShellCommand("npm run pipe", "script-terminal");
assert.equal(pipeResult.exitCode, 0, pipeResult.stderr);
assert.equal(pipeResult.stdout, "");
assert.equal(scriptController.getSnapshot().project!.readText("piped.txt"), "PIPELINE");
const buildAliasResult = await scriptController.runShellCommand("npm run bundle", "script-terminal");
assert.equal(buildAliasResult.exitCode, 0, buildAliasResult.stderr);
assert.match(buildAliasResult.stdout, /^build ok files=/);
assert.match(scriptController.getSnapshot().project!.readText("dist/index.html"), /<!doctype html>/i);
assert.equal(readWorkspacePackageScript(scriptController.getSnapshot().workflow!, "serve").kind, "dev");
scriptController.dispose();

const never = () => new Promise<{ stdout: string; stderr: string; exitCode: number }>(() => undefined);
const firstLong = createPreviewShellSession({
  getCwd: () => "/workspace/first",
  getProject: () => null,
  install: never,
  runScript: never,
  restartDev: never
});
const secondLong = createPreviewShellSession({
  getCwd: () => "/workspace/second",
  getProject: () => null,
  install: never,
  runScript: never,
  restartDev: never
});
await firstLong.run("export SESSION=first");
assert.equal(firstLong.session.snapshot().env.SESSION, "first");
assert.equal(secondLong.session.snapshot().env.SESSION, undefined);
firstLong.session.resize(132, 40);
secondLong.session.resize(90, 25);
assert.deepEqual(firstLong.session.snapshot().size, { cols: 132, rows: 40 });
assert.deepEqual(secondLong.session.snapshot().size, { cols: 90, rows: 25 });
const firstPending = firstLong.run("pnpm run dev");
const secondPending = secondLong.run("pnpm run dev");
assert.equal(firstLong.session.activeEntry?.cwd, "/workspace/first");
assert.equal(secondLong.session.activeEntry?.cwd, "/workspace/second");
assert.equal(firstLong.session.signal("SIGTERM"), true);
assert.equal(secondLong.session.signal("SIGKILL"), true);
assert.equal((await firstPending).exitCode, 143);
assert.equal((await secondPending).exitCode, 137);

console.log("preview-service terminal session control ok");
