import assert from "node:assert/strict";

import { createPreviewWorkflowController } from "../../../packages/workspace-runtime/src/index.ts";

// Project environment variables reach the shell, `node` and package scripts, and the workspace
// never holds them: only the process environment does.
let environment: Record<string, string> = { API_URL: "https://api.example.test", SESSION_KEY: "s3cret-value" };
const controller = createPreviewWorkflowController({ processEnvironment: () => environment });
controller.loadTemplate("vite-react");

const listed = await controller.runShellCommand("env", "terminal-env");
assert.match(listed.stdout, /^API_URL=https:\/\/api\.example\.test$/mu);
assert.match(listed.stdout, /^SESSION_KEY=s3cret-value$/mu);
assert.match(listed.stdout, /^PATH=/mu, "the runtime keeps its own PATH");

await controller.createTextFile("print-env.js", "console.log(`${process.env.API_URL}|${process.env.SESSION_KEY}`);\n");
const node = await controller.runShellCommand("node print-env.js", "terminal-env");
assert.equal(node.exitCode, 0, node.stderr);
assert.equal(node.stdout.trim(), "https://api.example.test|s3cret-value");

const exported = controller.exportProjectFiles();
assert.ok(exported.some((file) => file.path === "print-env.js"));
for (const file of exported) {
  assert.doesNotMatch(
    new TextDecoder().decode(file.bytes),
    /s3cret-value/u,
    "a project variable must never be written into a file"
  );
}

// A shell opened later reads the variables again.
environment = { API_URL: "https://changed.example.test" };
const reopened = await controller.runShellCommand("env", "terminal-later");
assert.match(reopened.stdout, /^API_URL=https:\/\/changed\.example\.test$/mu);
assert.doesNotMatch(reopened.stdout, /SESSION_KEY/u);
controller.dispose();
console.log("workspace-runtime project environment ok");
