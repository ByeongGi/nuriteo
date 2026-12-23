// AsyncLocalStorage across every way a continuation can run: enterWith and the store API, Node's
// own schedulers, the syntax the await rewrite has to cover, and callbacks from native bindings;
// and async_hooks destroy for the resources lib/ retires.
// Each program lives in async-context-scenarios/ as plain JavaScript and prints only what Node 26.15.1
// guarantees (the store each labelled point sees, sorted where callbacks race), compared with host Node.
import fs from "node:fs";

import type { Scenario } from "./scenarios.ts";

const program = (name: string): Readonly<Record<string, string>> => ({
  "main.js": fs.readFileSync(new URL(`./async-context-scenarios/${name}.cjs`, import.meta.url), "utf8")
});

export const ASYNC_CONTEXT_SCENARIOS: readonly Scenario[] = [
  "als-enter-with",
  "als-api",
  "als-scheduling",
  "als-syntax",
  "als-lib",
  "als-bindings",
  "async-hooks-destroy",
  "als-http2"
].map((name) => ({
  name,
  main: "main.js",
  files: program(name)
}));
