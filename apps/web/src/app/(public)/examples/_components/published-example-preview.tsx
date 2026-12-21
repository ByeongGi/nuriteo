"use client";

import type { PublicPublishedExample } from "@nuriteo/api-client";

import { usePublishedExamplePreview } from "@/app/(public)/examples/_hooks/use-published-example-preview.ts";
import { IsolatedPreviewPanel } from "@/projects/_components/isolated-preview-panel.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

import type { PreviewOriginConfiguration } from "@/runtime/preview-origin-contract.ts";

interface PublishedExamplePreviewProps {
  readonly assetRevision?: string;
  readonly example: PublicPublishedExample;
  readonly previewConfiguration: PreviewOriginConfiguration;
}

export function PublishedExamplePreview({
  assetRevision,
  example,
  previewConfiguration
}: PublishedExamplePreviewProps) {
  const e = useMessages().publicPages.examples;
  const preview = usePublishedExamplePreview({ assetRevision, example, previewConfiguration });
  return (
    <IsolatedPreviewPanel
      disabledText={e.previewDisabled}
      frameTitle={formatMessage(e.previewFrameTitle, { name: example.name })}
      idleText={e.previewIdle}
      loadingText={e.previewLoading}
      preview={preview}
      subject={e.subject}
    />
  );
}
