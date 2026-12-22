// Needs the kernel wasm (pnpm build:kernel-wasm) and the lib table (pnpm build:node-layer).
await import("./cli.test.ts");
await import("./cli-commands.test.ts");
await import("./lib-table.test.ts");
await import("./await-plans.test.ts");
await import("./binding-callbacks.test.ts");
await import("./scenarios.test.ts");
await import("./pipeline.test.ts");
await import("./cpus.test.ts");
await import("./next-bundler.test.ts");
await import("./net/fs-watch.test.ts");
export {};
