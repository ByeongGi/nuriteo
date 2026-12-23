"use client";

import type { SharedProject } from "@nuriteo/api-client";
import { useMemo } from "react";

import { examplesStyles } from "@/app/(public)/examples/_components/examples.styles.ts";
import { SharedFilesFailure, SharedProjectViewer } from "@/app/(public)/share/_components/shared-project-viewer.tsx";
import { useSharedProjectFiles } from "@/app/(public)/share/_hooks/use-shared-project-files.ts";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { PageHeader } from "@/components/ui/page-header.tsx";
import { Page } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { DuplicateProjectForm } from "@/projects/_components/duplicate-project-form.tsx";
import { IsolatedPreviewPanel } from "@/projects/_components/isolated-preview-panel.tsx";
import { useIsolatedPreview, type IsolatedPreviewSource } from "@/projects/_hooks/use-isolated-preview.ts";

import type { PreviewOriginConfiguration } from "@/runtime/preview-origin-contract.ts";
import { formatMessage } from "#src/i18n/format.ts";
import { useLocale, useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Locale } from "#src/i18n/locale.ts";
import type { Messages } from "#src/i18n/messages/index.ts";

const DATE_OPTIONS: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Seoul" };

export interface SharedProjectScreenProps {
  readonly previewConfiguration: PreviewOriginConfiguration;
  readonly project: SharedProject;
  readonly token: string;
}

export function SharedProjectScreen({ previewConfiguration, project, token }: SharedProjectScreenProps) {
  const s = useMessages().publicPages.share;
  const locale = useLocale();
  const styles = examplesStyles();
  const { retry, selectedPath, setSelectedPath, state } = useSharedProjectFiles(token, project.hasContent);
  const loadedFiles = state.status === "ready" ? state.files : undefined;
  const source = useMemo<IsolatedPreviewSource>(
    () => ({
      displayName: project.name,
      subject: s.subject,
      async loadFiles(signal) {
        if (loadedFiles !== undefined) return loadedFiles;
        const content = await import("@/published-example/public-preview-content.ts");
        return (await content.loadSharedProjectContent(token, { signal })).files;
      },
      bindPreview(bridgeModule, options) {
        return bridgeModule.createShareLinkPreviewBridge({ ...options, token });
      }
    }),
    [loadedFiles, project.name, s.subject, token]
  );
  const preview = useIsolatedPreview({ previewConfiguration, source });
  const returnTo = `/share/${token}`;

  return (
    <Page>
      <PageHeader title={project.name} description={sharedDescription(project, s, locale)} />
      <Panel flush title={s.files}>
        {state.status === "loading" ? (
          <p className="m-0 p-5 text-sm text-muted-foreground" role="status">
            {s.loadingFiles}
          </p>
        ) : null}
        {state.status === "failed" ? <SharedFilesFailure message={state.message} onRetry={retry} /> : null}
        {state.status === "ready" ? (
          <SharedProjectViewer
            files={state.files}
            onSelect={setSelectedPath}
            projectKey={`share:${project.version}`}
            selectedPath={selectedPath}
          />
        ) : null}
      </Panel>
      <div className={styles.layout()}>
        {project.hasContent ? (
          <IsolatedPreviewPanel
            disabledText={s.previewDisabled}
            frameTitle={formatMessage(s.previewFrameTitle, { name: project.name })}
            idleText={s.previewIdle}
            loadingText={s.previewLoading}
            preview={preview}
            subject={s.subject}
          />
        ) : (
          <Panel title={s.previewTitle}>
            <p className={styles.text()}>{s.noContent}</p>
          </Panel>
        )}
        <div className={styles.side()}>
          <Panel title={s.forkTitle} description={s.forkDescription}>
            <DuplicateProjectForm
              returnTo={returnTo}
              source={{ kind: "share-link", token }}
              sourceName={project.name}
            />
          </Panel>
          {project.hasContent ? (
            <Panel title={s.downloadTitle} description={s.downloadDescription}>
              <a
                className={buttonVariants({ className: styles.download() })}
                download="nuriteo-shared-project.tar"
                href={`/api/v1/project-share-links/${token}/content`}
                rel="noreferrer"
              >
                {s.download}
              </a>
            </Panel>
          ) : null}
        </div>
      </div>
    </Page>
  );
}

function sharedDescription(project: SharedProject, s: Messages["publicPages"]["share"], locale: Locale): string {
  const parts = [s.readOnly, project.scope === "organization" ? s.sharedWithOrganization : s.sharedWithLink];
  if (project.expiresAt !== null) {
    parts.push(
      formatMessage(s.expiresAt, {
        date: new Intl.DateTimeFormat(locale, DATE_OPTIONS).format(new Date(project.expiresAt))
      })
    );
  }
  return parts.join(" · ");
}
