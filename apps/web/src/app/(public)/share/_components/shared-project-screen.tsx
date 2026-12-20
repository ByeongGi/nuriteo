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

const dateFormatter = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Seoul" });

export interface SharedProjectScreenProps {
  readonly previewConfiguration: PreviewOriginConfiguration;
  readonly project: SharedProject;
  readonly token: string;
}

export function SharedProjectScreen({ previewConfiguration, project, token }: SharedProjectScreenProps) {
  const styles = examplesStyles();
  const { retry, selectedPath, setSelectedPath, state } = useSharedProjectFiles(token, project.hasContent);
  const loadedFiles = state.status === "ready" ? state.files : undefined;
  const source = useMemo<IsolatedPreviewSource>(() => ({
    displayName: project.name,
    subject: "프로젝트",
    async loadFiles(signal) {
      if (loadedFiles !== undefined) return loadedFiles;
      const content = await import("@/published-example/public-preview-content.ts");
      return (await content.loadSharedProjectContent(token, { signal })).files;
    },
    bindPreview(bridgeModule, options) {
      return bridgeModule.createShareLinkPreviewBridge({ ...options, token });
    }
  }), [loadedFiles, project.name, token]);
  const preview = useIsolatedPreview({ previewConfiguration, source });
  const returnTo = `/share/${token}`;

  return (
    <Page>
      <PageHeader
        title={project.name}
        description={sharedDescription(project)}
      />
      <Panel flush title="파일">
        {state.status === "loading" ? <p className="m-0 p-5 text-sm text-muted-foreground" role="status">파일을 불러오는 중…</p> : null}
        {state.status === "failed" ? <SharedFilesFailure message={state.message} onRetry={retry} /> : null}
        {state.status === "ready" ? (
          <SharedProjectViewer files={state.files} onSelect={setSelectedPath} projectKey={`share:${project.version}`} selectedPath={selectedPath} />
        ) : null}
      </Panel>
      <div className={styles.layout()}>
        {project.hasContent ? (
          <IsolatedPreviewPanel
            disabledText="이 서버에서는 바로 실행해 볼 수 없습니다. 내 워크스페이스로 복제해 실행하세요."
            frameTitle={`${project.name} 미리보기`}
            idleText="버튼을 누르면 이 프로젝트가 브라우저에서 실행되고 결과가 여기에 나타납니다. 원본에는 아무것도 저장되지 않습니다."
            loadingText="프로젝트를 준비하고 있습니다. 잠시만 기다려 주세요…"
            preview={preview}
            subject="프로젝트"
          />
        ) : <Panel title="미리보기"><p className={styles.text()}>저장된 파일이 없어 실행할 내용이 없습니다.</p></Panel>}
        <div className={styles.side()}>
          <Panel title="내 워크스페이스로 복제" description="원본과 연결되지 않은 새 프로젝트가 만들어집니다. 복제본은 자유롭게 고칠 수 있습니다.">
            <DuplicateProjectForm
              returnTo={returnTo}
              source={{ kind: "share-link", token }}
              sourceName={project.name}
            />
          </Panel>
          {project.hasContent ? (
            <Panel title="파일로 받기" description="마지막으로 저장한 파일입니다. 원본의 권한, Git 연결, 환경값은 들어 있지 않습니다.">
              <a className={buttonVariants({ className: styles.download() })} download="nuriteo-shared-project.tar" href={`/api/v1/project-share-links/${token}/content`} rel="noreferrer">압축 파일 다운로드</a>
            </Panel>
          ) : null}
        </div>
      </div>
    </Page>
  );
}

function sharedDescription(project: SharedProject): string {
  const parts = ["읽기 전용", project.scope === "organization" ? "조직 멤버에게 공유됨" : "링크로 공유됨"];
  if (project.expiresAt !== null) parts.push(`${dateFormatter.format(new Date(project.expiresAt))}까지`);
  return parts.join(" · ");
}
