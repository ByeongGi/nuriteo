// The test runner entry: Node plus the process-runtime test programs (echo, cat, args, tty, ...).
import { runWorker } from "../../process-runtime/src/index.ts";
import { libLoader, nodeProgram } from "../src/program.ts";
import { testPrograms } from "./programs.ts";

const node = nodeProgram(libLoader(new URL("../dist/node-lib.json", import.meta.url)));
await runWorker(testPrograms(node));
