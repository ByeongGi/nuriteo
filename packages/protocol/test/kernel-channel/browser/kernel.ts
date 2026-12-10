import { KernelServer } from "../../../src/kernel-channel/index.ts";
import { createFakeKernel } from "../fake-kernel.ts";
import type { FakeHostEvent } from "../fake-kernel.ts";

const server = new KernelServer<FakeHostEvent>();
const kernel = createFakeKernel(server, {
  onBlocked: (task, slot, nr) => postMessage({ kind: "blocked", task, slot, nr })
});

addEventListener("message", (event: MessageEvent<unknown>) => {
  const data = event.data;
  if (typeof data !== "object" || data === null || !("kind" in data)) return;
  if (data.kind === "open" && "count" in data && typeof data.count === "number") {
    postMessage({ kind: "opened", channels: Array.from({ length: data.count }, () => server.openChannel()) });
  } else if (data.kind === "wake" && "value" in data && typeof data.value === "number") {
    server.postHostEvent({ kind: "wake", value: data.value });
  } else if (data.kind === "trap") {
    server.postHostEvent({ kind: "trap" });
  }
});

server.run(kernel).catch((error: unknown) => postMessage({ kind: "died", message: String(error) }));
postMessage({ kind: "ready" });
