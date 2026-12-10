export {};

// Marks for the spawn benchmark: when this entry began running, and when the runtime and programs had loaded.
Reflect.set(globalThis, "begunAt", performance.timeOrigin + performance.now());
const { runWorker } = await import("../src/index.ts");
const { PROGRAMS } = await import("./programs.ts");
Reflect.set(globalThis, "loadedAt", performance.timeOrigin + performance.now());
await runWorker(PROGRAMS);
