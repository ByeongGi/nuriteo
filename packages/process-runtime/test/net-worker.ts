const { runWorker } = await import("../src/index.ts");
const { NET_PROGRAMS } = await import("./net-programs.ts");
await runWorker(NET_PROGRAMS);
export {};
