// Needs the kernel wasm (pnpm build:kernel-wasm) and the lib table (pnpm build:node-layer).
await import("./http-parser.test.ts");
await import("./tcp.test.ts");
await import("./http.test.ts");
await import("./http2.test.ts");
await import("./preview.test.ts");
await import("./inbound.test.ts");
await import("./guest-http.test.ts");
await import("./guest-https.test.ts");
await import("./guest-websocket.test.ts");
await import("./fetch-relay.test.ts");
export {};
