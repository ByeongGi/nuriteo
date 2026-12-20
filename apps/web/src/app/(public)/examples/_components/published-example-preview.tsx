"use client";

import type { PublicPublishedExample } from "@nuriteo/api-client";

import { usePublishedExamplePreview } from "@/app/(public)/examples/_hooks/use-published-example-preview.ts";
import { IsolatedPreviewPanel } from "@/projects/_components/isolated-preview-panel.tsx";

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
  const preview = usePublishedExamplePreview({ assetRevision, example, previewConfiguration });
  return (
    <IsolatedPreviewPanel
      disabledText="이 서버에서는 예제를 바로 실행해 볼 수 없습니다. 내 워크스페이스로 복제하거나 파일을 내려받아 살펴보세요."
      frameTitle={`${example.name} 미리보기`}
      idleText="버튼을 누르면 예제가 실행되고 결과가 여기에 나타납니다."
      loadingText="예제를 준비하고 있습니다. 잠시만 기다려 주세요…"
      preview={preview}
      subject="예제"
    />
  );
}
