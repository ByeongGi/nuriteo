"use client";

import type { PublicPublishedExample } from "@nuriteo/api-client";

import { usePublishedExamplePreview } from "@/app/(public)/examples/_hooks/use-published-example-preview.ts";
import { examplesStyles } from "@/app/(public)/examples/_components/examples.styles.ts";
import { SystemStateMessage } from "@/app/_components/system-state-message.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Panel } from "@/components/ui/panel.tsx";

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
  const styles = examplesStyles();
  const {
    attachPreviewFrame,
    disabled,
    error,
    previewUrl,
    startPreview,
    status,
    stopPreview
  } = usePublishedExamplePreview({ assetRevision, example, previewConfiguration });

  if (disabled) {
    return (
      <Panel title="미리보기">
        <p className={styles.text()} role="status">이 서버에서는 예제를 바로 실행해 볼 수 없습니다. 내 워크스페이스로 복제하거나 파일을 내려받아 살펴보세요.</p>
      </Panel>
    );
  }

  return (
    <Panel
      title="미리보기"
      description="이 브라우저 안의 격리된 공간에서 실행합니다. 내 계정 정보는 예제에 전달되지 않습니다."
      actions={status === "running" ? <Button onClick={() => void stopPreview()}>미리보기 종료</Button> : undefined}
    >
      <div className={styles.preview()}>
        {error === undefined ? null : <SystemStateMessage tone="danger">{error}</SystemStateMessage>}
        {status === "loading" ? (
          <div className={styles.previewIdle()}>
            <p className={styles.text()} role="status">예제를 준비하고 있습니다. 잠시만 기다려 주세요…</p>
            <Button onClick={() => void stopPreview()}>미리보기 취소</Button>
          </div>
        ) : null}
        {status === "stopping" ? <div className={styles.previewIdle()}><p className={styles.text()} role="status">미리보기를 종료하는 중…</p></div> : null}
        {status === "idle" ? (
          <div className={styles.previewIdle()}>
            <p className={styles.text()}>버튼을 누르면 예제가 실행되고 결과가 여기에 나타납니다.</p>
            <Button aria-label="격리 미리보기 실행" onClick={() => void startPreview()}>미리보기 실행</Button>
          </div>
        ) : null}
        {previewUrl !== undefined ? (
          <div data-public-preview-url={previewUrl}>
            <iframe
              ref={attachPreviewFrame}
              title={`${example.name} 미리보기`}
              className={styles.previewIframe()}
              src={previewUrl}
              sandbox="allow-scripts allow-same-origin"
              allow="cross-origin-isolated"
              referrerPolicy="no-referrer"
            />
          </div>
        ) : null}
      </div>
    </Panel>
  );
}
