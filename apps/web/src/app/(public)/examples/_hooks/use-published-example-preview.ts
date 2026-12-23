"use client";

import { useMemo } from "react";

import { createRetryableLazyFeature } from "@/lib/retryable-lazy-feature.ts";
import { useIsolatedPreview, type IsolatedPreviewSource } from "@/projects/_hooks/use-isolated-preview.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

import type { PublicPublishedExample } from "@nuriteo/api-client";
import type { PreviewOriginConfiguration } from "@/runtime/preview-origin-contract.ts";

const contentFeature = createRetryableLazyFeature(() => import("@/published-example/public-preview-content.ts"));

interface PublishedExamplePreviewInput {
  readonly assetRevision?: string | undefined;
  readonly example: PublicPublishedExample;
  readonly previewConfiguration: PreviewOriginConfiguration;
}

export function usePublishedExamplePreview({
  assetRevision,
  example,
  previewConfiguration
}: PublishedExamplePreviewInput) {
  const subject = useMessages().publicPages.examples.subject;
  const { name, publicId, versionNumber } = example;
  const source = useMemo<IsolatedPreviewSource>(
    () => ({
      displayName: name,
      subject,
      async loadFiles(signal) {
        const content = await contentFeature.load();
        return (await content.loadPublicPreviewContent({ publicId, versionNumber }, { signal })).files;
      },
      bindPreview(bridgeModule, options) {
        return bridgeModule.createPublishedExamplePreviewBridge({ ...options, publicId, versionNumber });
      }
    }),
    [name, publicId, subject, versionNumber]
  );
  return useIsolatedPreview({ assetRevision, previewConfiguration, source });
}
