import type { IntegrationCaCollection } from "@nuriteo/api-client";
import Link from "next/link";

import { SmtpCertificates } from "#src/app/(admin)/admin/_components/integration-ca-console.tsx";
import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { EmptyState } from "#src/components/ui/empty-state.tsx";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page, PageForm } from "#src/components/ui/page.tsx";
import { Panel } from "#src/components/ui/panel.tsx";

interface SmtpTrustScreenProps {
  /** Undefined until a mail server is configured. */
  readonly collection: IntegrationCaCollection | undefined;
}

export function SmtpTrustScreen({ collection }: SmtpTrustScreenProps) {
  return (
    <Page>
      <PageHeader
        title="SMTP 인증서"
        description="회사 메일 서버가 내부 인증 기관(CA)의 인증서를 쓸 때만 필요합니다. 공인 인증서를 쓰면 등록하지 않아도 됩니다."
      />
      {collection === undefined ? (
        <Panel flush>
          <EmptyState
            title="먼저 메일 서버를 설정하세요"
            action={<Link className={buttonVariants({ variant: "primary" })} href="/admin/system/settings">인스턴스 설정 열기</Link>}
          >
            SMTP 서버 주소와 보안 방식을 저장하면 이 화면에서 인증서를 등록할 수 있습니다.
          </EmptyState>
        </Panel>
      ) : (
        <PageForm>
          <Panel title="사설 인증서" description={certificateSummary(collection)}>
            <SmtpCertificates initialCollection={collection} />
          </Panel>
        </PageForm>
      )}
    </Page>
  );
}

function certificateSummary(collection: IntegrationCaCollection): string {
  if (collection.items.some((item) => item.state === "active")) {
    return "메일을 보낼 때 등록한 인증서로 서버를 확인합니다. 새 인증서를 저장해도 적용하기 전까지는 기존 인증서를 계속 씁니다.";
  }
  return "지금은 공인 인증서만 신뢰합니다.";
}
