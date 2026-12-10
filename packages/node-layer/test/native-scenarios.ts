// Scenarios for the bindings backed by node-native.wasm (zlib, digests, HMAC, random). Each program
// lives in native-scenarios/ as plain JavaScript and is compared with host Node like the rest.
import fs from "node:fs";

import type { Scenario } from "./scenarios.ts";

const program = (name: string): Readonly<Record<string, string>> => ({ "main.js": fs.readFileSync(new URL(`./native-scenarios/${name}.cjs`, import.meta.url), "utf8") });

export const NATIVE_SCENARIOS: readonly Scenario[] = ["zlib-formats", "zlib-streams", "zlib-errors", "crypto-hash", "crypto-random", "large-inputs"].map((name) => ({
  name,
  main: "main.js",
  files: program(name)
}));
