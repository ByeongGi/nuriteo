"use client";

import type { IntegrationCaBundle, IntegrationCaCollection, IntegrationCaType } from "@nuriteo/api-client";

import { AdminResultNotice } from "@/app/(admin)/admin/_components/admin-notice.tsx";
import { useIntegrationCaConsole } from "@/app/(admin)/admin/_hooks/use-integration-ca-console.ts";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { CollapsibleContent, CollapsibleIndicator, CollapsiblePanel, CollapsibleRoot, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import { TextareaField } from "@/components/ui/field.tsx";

type CaConsole = ReturnType<typeof useIntegrationCaConsole>;

/** Most integrations use a public certificate, so this stays closed and loads only when opened. */
export function IntegrationCaDisclosure({ integrationId, type }: { readonly integrationId: string; readonly type: IntegrationCaType }) {
  const certificates = useIntegrationCaConsole(undefined, type, integrationId);
  return (
    <section aria-label="사설 인증서">
      <CollapsibleRoot onOpenChange={(open) => { if (open && certificates.items === undefined) void certificates.load(); }}>
        <CollapsibleTrigger>사설 인증서 (선택)<CollapsibleIndicator>⌄</CollapsibleIndicator></CollapsibleTrigger>
        <CollapsiblePanel>
          <CollapsibleContent className="grid gap-5 py-4">
            <p className="m-0">서버가 회사 내부 인증 기관(CA)의 인증서를 쓸 때만 등록하세요. 공인 인증서를 쓰면 필요하지 않습니다.</p>
            <CertificateManager {...certificates} />
          </CollapsibleContent>
        </CollapsiblePanel>
      </CollapsibleRoot>
    </section>
  );
}

export function SmtpCertificates({ initialCollection }: { readonly initialCollection: IntegrationCaCollection }) {
  return <CertificateManager {...useIntegrationCaConsole(initialCollection, "smtp", "default")} emphasizeNextStep />;
}

function CertificateManager({ activate, emphasizeNextStep = false, items, load, message, pending, stage }: CaConsole & { readonly emphasizeNextStep?: boolean }) {
  if (items === undefined) {
    return (
      <div className="grid justify-items-start gap-3" aria-busy={pending}>
        <AdminResultNotice result={message} />
        {pending ? <p className="m-0" role="status">인증서를 불러오는 중…</p> : <Button onClick={() => void load()}>다시 불러오기</Button>}
      </div>
    );
  }
  const hasCandidate = items.some((item) => item.state === "candidate");
  return (
    <>
      {items.length === 0 ? null : (
        <ul aria-label="등록한 인증서" className="m-0 grid list-none divide-y divide-border p-0">
          {items.map((item) => <CertificateRow item={item} key={item.id} pending={pending} emphasized={emphasizeNextStep} onActivate={() => void activate(item)} />)}
        </ul>
      )}
      <form className="grid gap-4" onSubmit={(event) => void stage(event)} aria-busy={pending}>
        <TextareaField
          label={items.length === 0 ? "CA 인증서 (PEM)" : "새 CA 인증서 (PEM)"}
          description="-----BEGIN CERTIFICATE-----로 시작하는 텍스트를 붙여 넣으세요. 최대 1MiB, 인증서 64개까지 등록할 수 있습니다."
          name="pem" required maxLength={1_048_576} rows={5} spellCheck={false} disabled={pending}
        />
        <p className="m-0 text-sm text-muted-foreground">저장해도 바로 적용되지 않습니다. 실제 연결을 확인한 뒤 활성화해야 적용됩니다.</p>
        <Button className="justify-self-start max-[40rem]:w-full" type="submit" variant={emphasizeNextStep && !hasCandidate ? "primary" : "secondary"} disabled={pending}>인증서 저장</Button>
      </form>
      <AdminResultNotice result={message} />
    </>
  );
}

function CertificateRow({ emphasized, item, onActivate, pending }: {
  readonly emphasized: boolean;
  readonly item: IntegrationCaBundle;
  readonly onActivate: () => void;
  readonly pending: boolean;
}) {
  const active = item.state === "active";
  const activateVariant = emphasized ? "primary" : "secondary";
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0">
      <div className="grid min-w-0 flex-1 basis-64 gap-1">
        <span className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
          {new Date(item.earliestExpiry).toLocaleDateString("ko-KR")}까지 유효
          <Badge size="sm" tone={active ? "success" : "warning"} variant="status">{active ? "적용 중" : "확인 필요"}</Badge>
        </span>
        <span className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">SHA-256 {item.fingerprints.join(", ")}</span>
      </div>
      {active ? null : <Button variant={activateVariant} disabled={pending} onClick={onActivate}>연결 확인 후 적용</Button>}
    </li>
  );
}
