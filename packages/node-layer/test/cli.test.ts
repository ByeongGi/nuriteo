// Which of Node's lib/internal/main/ scripts a command line runs, as node.cc StartExecution picks it.
import assert from "node:assert/strict";

import { NodeCliError, nodeMain, parseNodeCommand } from "../src/cli.ts";

const mainWith = (tty: boolean, argv: readonly string[]): string =>
  nodeMain(parseNodeCommand(["node", ...argv]), () => tty);
const main = (...argv: string[]): string => mainWith(false, argv);

assert.equal(main("server.js"), "run_main_module");
// --watch and --watch-path run watch_mode.js, which spawns the script without them and restarts it on changes.
assert.equal(main("--watch", "server.js"), "watch_mode");
assert.equal(main("--watch-path=src", "src/index.js"), "watch_mode");
assert.equal(main("--watch-path", "src", "--watch-path", "public", "src/index.js"), "watch_mode");
assert.deepEqual(parseNodeCommand(["node", "--watch", "server.js", "--port", "1"]).argv, [
  "node",
  "server.js",
  "--port",
  "1"
]);
assert.equal(main("--watch"), "watch_mode");

// Only a command line with nothing to run reads stdin, and on a terminal that is the REPL.
assert.equal(main(), "eval_stdin");
assert.equal(mainWith(true, []), "repl");
assert.equal(mainWith(true, ["-"]), "eval_stdin");
assert.equal(main("-i"), "repl");
assert.equal(main("-i", "-e", "1"), "repl");
assert.equal(main("-p", "1"), "eval_string");
for (const word of ["-v", "--version"]) assert.equal(mainWith(true, [word]), "version");
for (const word of ["-h", "--help"]) assert.equal(mainWith(true, [word]), "print_help");
assert.equal(main("-c", "server.js"), "check_syntax");
assert.equal(main("--test"), "test_runner");
assert.equal(main("--test", "--watch", "a.test.js"), "test_runner");
// A script's own arguments are not Node's.
assert.equal(main("server.js", "--version"), "run_main_module");

// What this layer cannot honor, and options that exclude each other, fail at once with a message.
const fails = (argv: readonly string[], message: RegExp): void => {
  assert.throws(
    () => mainWith(true, argv),
    (error) => error instanceof NodeCliError && error.exitCode === 9 && message.test(error.message),
    argv.join(" ")
  );
};
fails(["--run", "build"], /^node: --run is not supported in this environment: use `npm run <script>`/u);
for (const word of ["--v8-options", "--completion-bash", "--build-snapshot"])
  fails([word], /is not supported in this environment/u);
fails(["inspect", "server.js"], /^node: inspect is not supported/u);
fails(["-c", "-e", "1"], /^node: either --check or --eval can be used, not both$/u);
fails(["--test", "-e", "1"], /^node: either --test or --eval can be used, not both$/u);
fails(["--watch", "-e", "1"], /^node: either --watch or --eval can be used, not both$/u);

console.log("node layer cli ok");
