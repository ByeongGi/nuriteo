import assert from "node:assert/strict";

import { kernelPreviewResponse } from "../../src/runtime/kernel/kernel-preview-origin.ts";
import { INITIAL_KERNEL_PREVIEW, nextKernelPreview, paneUrl } from "../../src/runtime/kernel/kernel-preview-state.ts";
import type { KernelPreviewInput, KernelPreviewState } from "../../src/runtime/kernel/kernel-preview-state.ts";

const run = (...inputs: KernelPreviewInput[]): KernelPreviewState =>
  inputs.reduce(nextKernelPreview, INITIAL_KERNEL_PREVIEW);
const URL_5173 = "https://r-a-p5173.preview.example/";

{
  assert.deepEqual(run().pane, { status: "waiting" });
  assert.deepEqual(run({ kind: "ports", ports: [5173] }).pane, { status: "connecting", port: 5173 });
  const shown = run({ kind: "ports", ports: [5173] }, { kind: "minted", port: 5173, url: URL_5173 });
  assert.deepEqual(shown.pane, { status: "showing", port: 5173, url: URL_5173 });
  assert.equal(paneUrl(shown.pane), URL_5173);
  console.log("  ok a server listening shows its port once its preview origin is minted");
}

{
  const restarted = run(
    { kind: "ports", ports: [5173] },
    { kind: "minted", port: 5173, url: URL_5173 },
    { kind: "ports", ports: [] }
  );
  assert.deepEqual(restarted.pane, { status: "restarting", port: 5173, url: URL_5173 });
  assert.equal(paneUrl(restarted.pane), URL_5173, "the page stays while the server restarts");
  assert.deepEqual(nextKernelPreview(restarted, { kind: "ports", ports: [5173] }).pane, {
    status: "showing",
    port: 5173,
    url: URL_5173
  });
  const stopped = nextKernelPreview(restarted, { kind: "grace-over", port: 5173 });
  assert.deepEqual(stopped.pane, { status: "stopped", port: 5173 });
  assert.equal(paneUrl(stopped.pane), undefined, "a server that stays down clears the pane");
  assert.deepEqual(
    nextKernelPreview(stopped, { kind: "ports", ports: [5173] }).pane,
    { status: "showing", port: 5173, url: URL_5173 },
    "the server coming back reuses its preview origin"
  );
  console.log("  ok a restart keeps the page, a stop clears it, and a server coming back returns to the same origin");
}

{
  const two = run({ kind: "ports", ports: [3000, 5173] });
  assert.deepEqual(two.pane, { status: "connecting", port: 3000 });
  const moved = run(
    { kind: "ports", ports: [3000] },
    { kind: "minted", port: 3000, url: "u3000" },
    { kind: "ports", ports: [5173] },
    { kind: "grace-over", port: 3000 }
  );
  assert.deepEqual(
    moved.pane,
    { status: "connecting", port: 5173 },
    "when the shown server stops for good, another listening one is shown"
  );
  assert.deepEqual(run({ kind: "ports", ports: [5173] }, { kind: "mint-failed", port: 5173 }).pane, {
    status: "failed",
    port: 5173
  });
  assert.deepEqual(
    run({ kind: "ports", ports: [5173] }, { kind: "ports", ports: [] }, { kind: "minted", port: 5173, url: URL_5173 })
      .pane,
    { status: "waiting" },
    "a mint that lands after its server left does not show it"
  );
  assert.deepEqual(
    run(
      { kind: "ports", ports: [5173] },
      { kind: "minted", port: 5173, url: URL_5173 },
      { kind: "grace-over", port: 5173 }
    ).pane.status,
    "showing",
    "a stale timer does nothing"
  );
  console.log("  ok several ports, failed mints, and late events settle to what is listening");
}

{
  const app = "http://127.0.0.1:3000";
  const worker = kernelPreviewResponse("/__vk_preview/sw.js", "serviceworker", app);
  assert.ok(
    worker.kind === "file" && worker.headers["Service-Worker-Allowed"] === "/",
    "the worker may control the whole preview origin"
  );
  assert.match(
    worker.headers["Content-Security-Policy"] ?? "",
    /script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'$/u,
    "the worker may compile the TLS module and fetch only from its origin"
  );
  const native = kernelPreviewResponse("/__vk_preview/node-native.wasm", "empty", app);
  assert.ok(
    native.kind === "file" && native.headers["Content-Type"] === "application/wasm",
    "the worker's TLS module is served beside it"
  );
  assert.equal(kernelPreviewResponse("/__vk_preview/other.js", "script", app).kind, "not-found");
  assert.equal(
    kernelPreviewResponse("/src/main.jsx", "script", app).kind,
    "not-found",
    "only a navigation gets the bootstrap page"
  );
  const page = kernelPreviewResponse("/some/route", "iframe", app);
  assert.ok(page.kind === "page");
  assert.match(page.body, /data-vk-preview="bootstrap"/u);
  assert.match(page.body, /src="\/__vk_preview\/client\.js\?app=http%3A%2F%2F127\.0\.0\.1%3A3000"/u);
  assert.match(page.headers["Content-Security-Policy"] ?? "", /frame-ancestors http:\/\/127\.0\.0\.1:3000;/u);
  assert.match(page.body, /미리보기를 준비하는 중/u);
  console.log(
    "  ok a preview origin serves its worker, client and TLS module, and a bootstrap page to navigations only"
  );
}

console.log("kernel preview state ok");
