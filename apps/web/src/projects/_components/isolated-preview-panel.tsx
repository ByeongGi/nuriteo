"use client";

import { examplesStyles } from "@/app/(public)/examples/_components/examples.styles.ts";
import { SystemStateMessage } from "@/app/_components/system-state-message.tsx";
import { Button } from "@/components/ui/button.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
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
export function IsolatedPreviewPanel({
  disabledText,
  frameTitle,
  idleText,
  loadingText,
  preview,
  subject
}: IsolatedPreviewPanelProps) {
  const p = useMessages().projectPanels.preview;
  const styles = examplesStyles();
  const { attachPreviewFrame, disabled, error, previewUrl, startPreview, status, stopPreview } = preview;

  if (disabled) {
    return (
      <Panel title={p.title}>
        <p className={styles.text()} role="status">
          {disabledText}
        </p>
      </Panel>
    );
  }

  return (
    <Panel
      title={p.title}
      description={formatMessage(p.description, { subject })}
      actions={status === "running" ? <Button onClick={() => void stopPreview()}>{p.stop}</Button> : undefined}
    >
      <div className={styles.preview()}>
        {error === undefined ? null : <SystemStateMessage tone="danger">{error}</SystemStateMessage>}
        {status === "loading" ? (
          <div className={styles.previewIdle()}>
            <p className={styles.text()} role="status">
              {loadingText}
            </p>
            <Button onClick={() => void stopPreview()}>{p.cancel}</Button>
          </div>
        ) : null}
        {status === "stopping" ? (
          <div className={styles.previewIdle()}>
            <p className={styles.text()} role="status">
              {p.stopping}
            </p>
          </div>
        ) : null}
        {status === "idle" ? (
          <div className={styles.previewIdle()}>
            <p className={styles.text()}>{idleText}</p>
            <Button aria-label={p.runLabel} onClick={() => void startPreview()}>
              {p.run}
            </Button>
          </div>
        ) : null}
        {previewUrl !== undefined ? (
          <div data-public-preview-url={previewUrl}>
            <iframe
              ref={attachPreviewFrame}
              title={frameTitle}
              className={styles.previewIframe()}
              src={previewUrl}
              sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-modals allow-popups"
              allow="cross-origin-isolated"
              referrerPolicy="no-referrer"
            />
          </div>
        ) : null}
      </div>
    </Panel>
  );
}
