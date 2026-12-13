// Serial on purpose: server.test.ts replaces Atomics.wait on this thread while it runs.
await import("./frame.test.ts");
await import("./sys.test.ts");
await import("./sys-process.test.ts");
await import("./server.test.ts");
await import("./doorbell-interleaving.test.ts");
await import("./workers.test.ts");
export {};
