// The worker every kernel process runs in: the built-in programs, Node among them. It captures
// the web APIs Node's bootstrap replaces before any program runs.
import { NODE_PATH, runWorker, systemPrograms } from "../../process-runtime/src/index.ts";
import { libLoader, nativeLoader, nodeProgram } from "./program.ts";

const node = nodeProgram(
  libLoader(new URL("../dist/node-lib.bin", import.meta.url)),
  nativeLoader(new URL("../native/node-native.wasm", import.meta.url))
);
await runWorker(systemPrograms(new Map([[NODE_PATH, node]])));
