"use client";

import { useEffect, useState } from "react";

import { initialSharedPath } from "@/app/(public)/share/_utils/shared-files.ts";
import { createRetryableLazyFeature } from "@/lib/retryable-lazy-feature.ts";

import type { PublicPreviewContentError } from "@/published-example/public-preview-content.ts";
import type { RuntimeBundleFile } from "@/runtime/runtime-adapter.ts";

const contentFeature = createRetryableLazyFeature(
  () => import("@/published-example/public-preview-content.ts")
);

type FilesState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly files: readonly RuntimeBundleFile[] }
  | { readonly status: "failed"; readonly message: string };

/** Downloads the shared bundle once; the viewer and the preview both read these files. */
export function useSharedProjectFiles(token: string, hasContent: boolean) {
  const [state, setState] = useState<FilesState>(hasContent ? { status: "loading" } : { status: "ready", files: [] });
  const [selectedPath, setSelectedPath] = useState<string>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!hasContent) return;
    const controller = new AbortController();
    setState({ status: "loading" });
    void contentFeature.load()
      .then((content) => content.loadSharedProjectContent(token, { signal: controller.signal }))
      .then((content) => {
        if (controller.signal.aborted) return;
        setState({ status: "ready", files: content.files });
        setSelectedPath((current) => current ?? initialSharedPath(content.files));
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setState({ status: "failed", message: contentErrorMessage(error) });
      });
    return () => controller.abort();
  }, [attempt, hasContent, token]);

  return { retry: () => setAttempt((value) => value + 1), selectedPath, setSelectedPath, state };
}

function contentErrorMessage(error: unknown): string {
  const code = (error as Partial<PublicPreviewContentError> | undefined)?.code;
  if (code === "PUBLIC_PREVIEW_CONTENT_UNAVAILABLE") return "공유 링크가 폐기되었거나 만료되어 파일을 열 수 없습니다.";
  if (code === "PUBLIC_PREVIEW_LIMIT_EXCEEDED") return "프로젝트가 커서 브라우저에서 열 수 없습니다. 내 워크스페이스로 복제해 살펴보세요.";
  if (code === "PUBLIC_PREVIEW_INTEGRITY_FAILED") return "파일이 손상되어 열지 않았습니다. 잠시 후 다시 시도하세요.";
  return "파일을 불러오지 못했습니다. 다시 시도하세요.";
}
