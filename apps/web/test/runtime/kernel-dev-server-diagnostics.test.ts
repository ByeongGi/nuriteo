import assert from "node:assert/strict";

import { savedDraftStatus } from "../../src/projects/studio/_utils/studio-shell-labels.ts";
import {
  createRuntimeAdapter,
  type RuntimeAdapter,
  type RuntimeMountInput
} from "../../src/runtime/runtime-adapter.ts";

const hash = "b".repeat(64);
const scopeId = "0199ee6c-c777-7000-8000-00000000b001";
const projectId = "0199ee6c-c777-7000-8000-00000000b002";

const navigatorValue = globalThis.navigator as Navigator & { serviceWorker?: unknown };
Object.defineProperty(navigatorValue, "serviceWorker", {
  configurable: true,
  value: {
    addEventListener() {},
    removeEventListener() {},
    async register() {
      return {};
    },
    ready: Promise.resolve({})
  }
});

async function mountedAdapter(devServerChangeDiagnostics: boolean | undefined): Promise<RuntimeAdapter> {
  const adapter = createRuntimeAdapter({
    origin: () => "https://nuriteo.test",
    createSupervisor: () => ({ boot: async () => ({}), async teardown() {} }),
    createProcessTable: () => ({ list: () => [], teardown() {} }),
    createWriterLease: () => ({
      status: "writer",
      async acquire() {
        return true;
      },
      async takeOver() {},
      async release() {}
    })
  });
  const input: RuntimeMountInput = {
    project: { id: projectId, storageScopeId: scopeId, workspaceScopeId: scopeId, displayName: "Kernel diagnostics" },
    assets: {
      systemWorkerUrl: new URL(`/runtime/${hash}/system-worker.js`, "https://nuriteo.test"),
      processWorkerUrl: new URL(`/runtime/${hash}/process-worker.js`, "https://nuriteo.test"),
      systemWasmUrl: new URL(`/runtime/${hash}/system.wasm`, "https://nuriteo.test"),
      previewServiceWorkerUrl: new URL(`/runtime/${hash}/preview-sw.js`, "https://nuriteo.test")
    },
    policy: { bootTimeoutMs: 2_000, relayTimeoutMs: 2_000, memoryLimitBytes: 64 * 1024 * 1024 },
    ...(devServerChangeDiagnostics === undefined ? {} : { devServerChangeDiagnostics }),
    reportDiagnostic() {}
  };
  await adapter.mount(input);
  await adapter.workspace.materializeTemplate("vite-react");
  return adapter;
}

function devServerCodes(adapter: RuntimeAdapter): string[] {
  return adapter
    .getState()
    .diagnostics.filter((diagnostic) => diagnostic.actions.some((action) => action.kind === "restart-dev-server"))
    .map((diagnostic) => diagnostic.code);
}

{
  const shipped = await mountedAdapter(undefined);
  shipped.workspace.deletePath("src/debug.ts");
  assert.deepEqual(
    devServerCodes(shipped),
    ["EDEVSERVER_SOURCE_DELETED"],
    "shipped runtime session still asks to restart its dev server after a deletion"
  );
  shipped.workspace.movePath("src/message.ts", "src/greeting.ts");
  assert.deepEqual(
    devServerCodes(shipped),
    ["EDEVSERVER_SOURCE_RENAMED"],
    "shipped runtime session still asks to restart its dev server after a rename"
  );
  await shipped.dispose();
}

{
  const kernel = await mountedAdapter(false);
  kernel.workspace.deletePath("src/debug.ts");
  assert.equal(
    kernel.workspace.getState().files.some((file) => file.path === "src/debug.ts"),
    false,
    "kernel deletion reached the workspace"
  );
  assert.deepEqual(
    devServerCodes(kernel),
    [],
    "kernel session raises no dev-server restart diagnostic for a synced deletion"
  );
  const moved = kernel.workspace.readText("src/message.ts");
  kernel.workspace.deletePath("src/message.ts");
  kernel.workspace.createText("src/greeting.ts", moved);
  assert.deepEqual(
    devServerCodes(kernel),
    [],
    "kernel session raises no dev-server restart diagnostic for a file the kernel moved"
  );
  kernel.workspace.movePath("src/greeting.ts", "src/salutation.ts");
  assert.deepEqual(
    devServerCodes(kernel),
    [],
    "kernel session raises no dev-server restart diagnostic for a rename in the Studio"
  );
  await kernel.dispose();
}

assert.equal(savedDraftStatus({ hmrState: "idle", onKernel: false }), "로컬 초안 저장됨 · 재시작 필요할 수 있음");
assert.equal(savedDraftStatus({ hmrState: "idle", onKernel: true }), "로컬 초안 저장됨");
assert.equal(savedDraftStatus({ hmrState: "connected", onKernel: false }), "로컬 초안 저장됨 · HMR 적용됨");
