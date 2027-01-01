/**
 * The service worker on a kernel preview origin: every request becomes HTTP to the guest port the
 * origin names, through a kernel net port bound to that port, and HTTPS when the guest's server
 * speaks only that (the worker then loads node-native.wasm from beside it). Bundled to
 * public/__vk_preview/sw.js.
 */
import { keptAsset } from "@nuriteo/browser-host/preview/kept-assets";
import { servePreview } from "@nuriteo/browser-host/preview/service-worker";
import type { PreviewWorkerScope } from "@nuriteo/browser-host/preview/service-worker";

import { arrivalPrelude } from "#src/runtime/kernel/preview-arrival.ts";
import { KERNEL_PREVIEW_FILES, KERNEL_PREVIEW_ROOT } from "#src/runtime/kernel/kernel-preview-origin.ts";

const scope = self as unknown as PreviewWorkerScope;

// The worker's own query names the app; the client it puts in every page needs it too.
const { search, searchParams } = new URL(scope.location.href);
const app = searchParams.get("app");
const clientScript = `${KERNEL_PREVIEW_ROOT}/${KERNEL_PREVIEW_FILES.client}${search}`;

servePreview(scope, {
  clientScript,
  client: () => keptAsset(clientScript),
  ...(app === null ? {} : { prelude: arrivalPrelude(app) }),
  embedderPolicy: "require-corp",
  messages: {
    connecting: "미리보기를 프로젝트에 연결하는 중…",
    notListening: (port) => `포트 ${port}에서 실행 중인 서버가 없습니다. 서버가 시작되면 미리보기가 다시 열립니다.`,
    lost: (port) =>
      `포트 ${port}의 서버와 연결이 끊겼습니다. 잠시 후 다시 시도하고, 서버가 다시 시작되면 바로 불러옵니다.`,
    started: (port) => `포트 ${port}에서 서버가 시작되었습니다. 불러오는 중…`
  },
  tlsModule: async () => {
    const response = await keptAsset(`${KERNEL_PREVIEW_ROOT}/${KERNEL_PREVIEW_FILES.nodeNative}`);
    if (!response.ok) throw new Error(`${KERNEL_PREVIEW_FILES.nodeNative}: ${response.status}`);
    return WebAssembly.compile(await response.arrayBuffer());
  }
});
