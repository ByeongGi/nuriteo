"use client";

import { useEffect, useState } from "react";

import { initialSharedPath } from "@/app/(public)/share/_utils/shared-files.ts";
import { createRetryableLazyFeature } from "@/lib/retryable-lazy-feature.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";

import type { PublicPreviewContentError } from "@/published-example/public-preview-content.ts";
import type { RuntimeBundleFile } from "@/runtime/runtime-adapter.ts";

const contentFeature = createRetryableLazyFeature(() => import("@/published-example/public-preview-content.ts"));

type FilesState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly files: readonly RuntimeBundleFile[] }
  | { readonly status: "failed"; readonly error: unknown };

type SharedFilesState =
  | Exclude<FilesState, { readonly status: "failed" }>
  | { readonly status: "failed"; readonly message: string };

/** Downloads the shared bundle once; the viewer and the preview both read these files. */
export function useSharedProjectFiles(token: string, hasContent: boolean) {
  const s = useMessages().publicPages.share;
  const [state, setState] = useState<FilesState>(hasContent ? { status: "loading" } : { status: "ready", files: [] });
  const [selectedPath, setSelectedPath] = useState<string>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!hasContent) return;
    const controller = new AbortController();
    setState({ status: "loading" });
    void contentFeature
      .load()
      .then((content) => content.loadSharedProjectContent(token, { signal: controller.signal }))
      .then((content) => {
        if (controller.signal.aborted) return;
        setState({ status: "ready", files: content.files });
        setSelectedPath((current) => current ?? initialSharedPath(content.files));
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setState({ status: "failed", error });
      });
    return () => controller.abort();
  }, [attempt, hasContent, token]);

  const shown: SharedFilesState =
    state.status === "failed" ? { status: "failed", message: contentErrorMessage(state.error, s) } : state;
  return { retry: () => setAttempt((value) => value + 1), selectedPath, setSelectedPath, state: shown };
}

function contentErrorMessage(error: unknown, s: Messages["publicPages"]["share"]): string {
  const code = (error as Partial<PublicPreviewContentError> | undefined)?.code;
  if (code === "PUBLIC_PREVIEW_CONTENT_UNAVAILABLE") return s.contentUnavailable;
  if (code === "PUBLIC_PREVIEW_LIMIT_EXCEEDED") return s.contentTooLarge;
  if (code === "PUBLIC_PREVIEW_INTEGRITY_FAILED") return s.contentCorrupted;
  return s.contentFailed;
}
