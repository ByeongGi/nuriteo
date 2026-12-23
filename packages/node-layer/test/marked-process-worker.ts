// The product's process worker (src/process-worker.ts) with spawn-phase marks for the spawn-cost
// bench: when the bundle began running, when its runtime had loaded, when the program was entered
// and when it exited, on the shared wall clock. A process whose environment names a SPAWN_MARK id
// posts them on the "vk-spawn-marks" BroadcastChannel.
import type { Program, ProgramContext } from "../../process-runtime/src/index.ts";

const at = (): number => performance.timeOrigin + performance.now();
const begun = at();
const { NODE_PATH, runWorker, systemPrograms } = await import("../../process-runtime/src/index.ts");
const { libLoader, nativeLoader, nodeProgram } = await import("../src/program.ts");
const loaded = at();

const SPAWN_MARK = "VK_SPAWN_MARK";
const channel = new BroadcastChannel("vk-spawn-marks");

function marked(program: Program): Program {
  return async (context: ProgramContext) => {
    const entered = at();
    const id = context.env[SPAWN_MARK];
    const post = (): void => {
      if (id !== undefined) channel.postMessage({ id, begun, loaded, entered, exited: at() });
    };
    const code = await program({
      ...context,
      exit: (status) => {
        post();
        return context.exit(status);
      }
    });
    post();
    return code;
  };
}

const node = nodeProgram(
  libLoader(new URL("../dist/node-lib.bin", import.meta.url)),
  nativeLoader(new URL("../native/node-native.wasm", import.meta.url))
);
const programs = systemPrograms(new Map([[NODE_PATH, node]]));
await runWorker(new Map([...programs].map(([path, program]) => [path, marked(program)])));
