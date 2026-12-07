import type { PublicPublishedExample, Workspace } from "@nuriteo/api-client";

import { examplesStyles } from "#src/app/(public)/examples/_components/examples.styles.ts";
import { ForkExampleForm } from "#src/app/(public)/examples/_components/fork-example-form.tsx";
import { PublishedExamplePreview } from "#src/app/(public)/examples/_components/published-example-preview.tsx";
import { formatPublishedDate } from "#src/app/(public)/examples/_utils/format-published-date.ts";
import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import type { PreviewOriginConfiguration } from "#src/runtime/preview-origin-contract.ts";

export interface ReadOnlyExampleShellProps {
  readonly example: PublicPublishedExample;
  readonly initialForkWorkspaces?: readonly Workspace[] | undefined;
  readonly previewConfiguration: PreviewOriginConfiguration;
}

export function ReadOnlyExampleShell({ example, initialForkWorkspaces, previewConfiguration }: ReadOnlyExampleShellProps) {
  const bundleHref = `/api/v1/published-examples/${example.publicId}/versions/${example.versionNumber}/content`;
  const styles = examplesStyles();
  return (
    <Page>
      <PageHeader
        back={{ href: "/examples", label: "공개 예제" }}
        title={example.name}
        description={`버전 ${example.versionNumber} · ${formatPublishedDate(example.publishedAt)} 게시 · 읽기 전용`}
      />
      <div className={styles.layout()}>
        <PublishedExamplePreview example={example} previewConfiguration={previewConfiguration} />
        <div className={styles.side()}>
          <Panel title="내 워크스페이스로 복제" description="원본과 연결되지 않은 새 프로젝트가 만들어집니다.">
            <ForkExampleForm example={example} initialWorkspaces={initialForkWorkspaces} />
          </Panel>
          <Panel title="파일로 받기" description={`버전 ${example.versionNumber}에 고정된 파일입니다. 원본이 바뀌어도 그대로이며 원본의 권한, Git 연결, 환경값은 들어 있지 않습니다.`}>
            <a className={buttonVariants({ className: styles.download() })} download="nuriteo-published-example.tar" href={bundleHref}>압축 파일 다운로드</a>
          </Panel>
        </div>
      </div>
    </Page>
  );
}
