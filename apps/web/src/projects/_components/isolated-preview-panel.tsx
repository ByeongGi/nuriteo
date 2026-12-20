"use client";

import { examplesStyles } from "@/app/(public)/examples/_components/examples.styles.ts";
import { SystemStateMessage } from "@/app/_components/system-state-message.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import type { useIsolatedPreview } from "@/projects/_hooks/use-isolated-preview.ts";

export interface IsolatedPreviewPanelProps {
  readonly disabledText: string;
  readonly frameTitle: string;
  readonly idleText: string;
  readonly loadingText: string;
  readonly preview: ReturnType<typeof useIsolatedPreview>;
  readonly subject: string;
}

/** The run, cancel, and stop surface around one isolated preview frame. */
export function IsolatedPreviewPanel({ disabledText, frameTitle, idleText, loadingText, preview, subject }: IsolatedPreviewPanelProps) {
  const styles = examplesStyles();
  const { attachPreviewFrame, disabled, error, previewUrl, startPreview, status, stopPreview } = preview;

  if (disabled) {
    return (
      <Panel title="미리보기">
        <p className={styles.text()} role="status">{disabledText}</p>
      </Panel>
    );
  }

  return (
    <Panel
      title="미리보기"
      description={`이 브라우저 안의 격리된 공간에서 실행합니다. 내 계정 정보는 ${subject}에 전달되지 않습니다.`}
      actions={status === "running" ? <Button onClick={() => void stopPreview()}>미리보기 종료</Button> : undefined}
    >
      <div className={styles.preview()}>
        {error === undefined ? null : <SystemStateMessage tone="danger">{error}</SystemStateMessage>}
        {status === "loading" ? (
          <div className={styles.previewIdle()}>
            <p className={styles.text()} role="status">{loadingText}</p>
            <Button onClick={() => void stopPreview()}>미리보기 취소</Button>
          </div>
        ) : null}
        {status === "stopping" ? <div className={styles.previewIdle()}><p className={styles.text()} role="status">미리보기를 종료하는 중…</p></div> : null}
        {status === "idle" ? (
          <div className={styles.previewIdle()}>
            <p className={styles.text()}>{idleText}</p>
            <Button aria-label="격리 미리보기 실행" onClick={() => void startPreview()}>미리보기 실행</Button>
          </div>
        ) : null}
        {previewUrl !== undefined ? (
          <div data-public-preview-url={previewUrl}>
            <iframe
              ref={attachPreviewFrame}
              title={frameTitle}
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
