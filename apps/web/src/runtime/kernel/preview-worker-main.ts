/**
 * The service worker on a kernel preview origin: every request becomes HTTP to the guest port the
 * origin names, through a kernel net port bound to that port. Bundled to public/__vk_preview/sw.js.
 */
import { servePreview } from "@nuriteo/browser-host/preview/service-worker";
import type { PreviewWorkerScope } from "@nuriteo/browser-host/preview/service-worker";

import { KERNEL_PREVIEW_FILES, KERNEL_PREVIEW_ROOT } from "#src/runtime/kernel/kernel-preview-origin.ts";

const scope = self as unknown as PreviewWorkerScope;

servePreview(scope, {
  // The worker's own query names the app; the client it puts in every page needs it too.
  clientScript: `${KERNEL_PREVIEW_ROOT}/${KERNEL_PREVIEW_FILES.client}${new URL(scope.location.href).search}`,
  embedderPolicy: "require-corp",
  messages: {
    connecting: "미리보기를 프로젝트에 연결하는 중…",
    notListening: (port) => `포트 ${port}에서 실행 중인 서버가 없습니다. 서버가 시작되면 미리보기가 다시 열립니다.`,
    started: (port) => `포트 ${port}에서 서버가 시작되었습니다. 불러오는 중…`
  }
});
