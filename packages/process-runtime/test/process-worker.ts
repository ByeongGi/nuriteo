import { runWorker } from "../src/index.ts";
import { PROGRAMS } from "./programs.ts";

Reflect.set(globalThis, "loadedAt", performance.timeOrigin + performance.now());
await runWorker(PROGRAMS);
