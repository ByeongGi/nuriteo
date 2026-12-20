// Which of Node's lib/internal/main/ scripts a command line runs, as node.cc StartExecution picks it.
import assert from "node:assert/strict";

import { parseNodeCommand } from "../src/cli.ts";

const main = (...argv: string[]): string => parseNodeCommand(["node", ...argv]).main;

assert.equal(main("server.js"), "run_main_module");
// --watch and --watch-path run watch_mode.js, which spawns the script without them and restarts it on changes.
assert.equal(main("--watch", "server.js"), "watch_mode");
assert.equal(main("--watch-path=src", "src/index.js"), "watch_mode");
assert.equal(main("--watch-path", "src", "--watch-path", "public", "src/index.js"), "watch_mode");
assert.deepEqual(parseNodeCommand(["node", "--watch", "server.js", "--port", "1"]).argv, ["node", "server.js", "--port", "1"]);
// With nothing to run, watch mode does not start.
assert.equal(main("--watch", "-e", "1"), "eval_string");
assert.equal(main("--watch"), "eval_stdin");

console.log("node layer cli ok");
