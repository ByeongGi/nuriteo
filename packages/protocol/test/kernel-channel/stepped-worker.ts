// One actor of doorbell-interleaving.test.ts: the real KernelServer, or a client running the real
// `publish`, with every atomic operation stopped at the coordinator's turnstile.
import { parentPort, workerData } from "node:worker_threads";

import { publish } from "../../src/kernel-channel/client-slot.ts";
import { attachChannel, KernelServer } from "../../src/kernel-channel/index.ts";
import { createFakeKernel, NR } from "./fake-kernel.ts";
import type { FakeHostEvent } from "./fake-kernel.ts";
import { endpoint, message, num, str } from "./harness.ts";
import { BUFFER_ID, stepAtomics } from "./stepping.ts";

const port = parentPort;
if (port === null) throw new Error("stepped-worker must run in a worker thread");

const data = message(workerData);
const control = data["control"];
if (!(control instanceof SharedArrayBuffer)) throw new TypeError("stepped-worker needs a control buffer");
const role = str(data, "role");
const stepping = stepAtomics(new Int32Array(control), role === "kernel" ? 0 : 1);
let server: KernelServer<FakeHostEvent> | undefined;

function report(error: unknown): void {
  stepping.disable();
  port?.postMessage({
    kind: "error",
    message: error instanceof Error ? (error.stack ?? error.message) : String(error)
  });
}

port.on("message", (value: unknown) => {
  const command = str(value, "kind");
  try {
    switch (command) {
      case "start": {
        const kernel = new KernelServer<FakeHostEvent>({ spinBudget: num(value, "spinBudget") });
        server = kernel;
        const subject = kernel.openChannel();
        const other = kernel.openChannel();
        stepping.register(kernel.doorbell, BUFFER_ID.doorbell);
        stepping.register(subject.endpoint.channel, BUFFER_ID.subject);
        port.postMessage({ kind: "opened", subject: subject.endpoint, other: other.endpoint });
        return;
      }
      case "run": {
        const kernel = server;
        if (kernel === undefined) throw new Error("run before start");
        stepping.enable();
        kernel.run(createFakeKernel(kernel)).then(() => {
          stepping.disable();
          port.postMessage({ kind: "stopped", calls: kernel.stats.calls });
        }, report);
        return;
      }
      case "stop":
        stepping.disable();
        server?.stop();
        return;
      case "publish": {
        const channel = attachChannel(endpoint(message(value)["endpoint"]));
        stepping.register(channel.endpoint.doorbell, BUFFER_ID.doorbell);
        stepping.register(channel.endpoint.channel, BUFFER_ID.subject);
        stepping.enable();
        publish(channel, channel.slots.sync, NR.getpid, []);
        stepping.finish();
        return;
      }
      default:
        throw new Error(`unknown stepped-worker command ${command}`);
    }
  } catch (error) {
    report(error);
  }
});
