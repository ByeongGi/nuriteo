import { parentPort, workerData } from "node:worker_threads";

import { KernelServer } from "../../src/kernel-channel/index.ts";
import { createFakeKernel } from "./fake-kernel.ts";
import type { FakeHostEvent } from "./fake-kernel.ts";
import { hostEvent, message, num, str, task } from "./harness.ts";

const port = parentPort;
if (port === null) throw new Error("kernel-worker must run in a worker thread");

const options = message(workerData);
const spinBudget = options["spinBudget"];
const server = new KernelServer<FakeHostEvent>(typeof spinBudget === "number" ? { spinBudget } : {});
const kernel = createFakeKernel(server, {
  onBlocked: (blockedTask, slot, nr) => port.postMessage({ kind: "blocked", task: blockedTask, slot, nr })
});

port.on("message", (value: unknown) => {
  const kind = str(value, "kind");
  switch (kind) {
    case "open": {
      const channels = Array.from({ length: num(value, "count") }, () => server.openChannel());
      port.postMessage({ kind: "opened", channels });
      return;
    }
    case "close": {
      const existed = server.closeChannel(task(value, "task"));
      port.postMessage({ kind: "closed", existed });
      return;
    }
    case "host":
      server.postHostEvent(hostEvent(message(value)["event"]));
      return;
    case "fail":
      server.fail();
      return;
    case "stop":
      server.stop();
      return;
    default:
      throw new Error(`unknown kernel command ${kind}`);
  }
});

server.run(kernel).then(
  () => port.postMessage({ kind: "stopped", stats: { ...server.stats } }),
  (error: unknown) => port.postMessage({ kind: "stopped", died: String(error), stats: { ...server.stats } })
);
