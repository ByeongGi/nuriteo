"use client";

import type { AdminSupportBundlePreview } from "@nuriteo/api-client";

import { ConsoleFeedback } from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { useSupportBundleDownload } from "#src/app/(admin)/admin/operations/_hooks/use-support-bundle-download.ts";
import { formatBytes } from "#src/app/(admin)/admin/operations/_utils/format.ts";
import { Button } from "#src/components/ui/button.tsx";
import {
  CollapsibleContent,
  CollapsibleIndicator,
  CollapsiblePanel,
  CollapsibleRoot,
  CollapsibleTrigger
} from "#src/components/ui/collapsible.tsx";
import { Panel } from "#src/components/ui/panel.tsx";

const ITEM_LABELS: Readonly<Record<string, string>> = {
  "release and non-sensitive runtime identity": "설치된 버전과 실행 환경 이름",
  "database schema and configuration fingerprint": "데이터베이스 버전과 설정 식별값",
  "dependency, cleanup, and aggregate usage state": "필수 서비스, 정리 작업, 전체 사용량 상태",
  "integration kind and active/disabled counts": "연동 종류와 사용 중인 개수",
  "bounded diagnostic codes and operation ID": "진단 코드와 작업 번호",
  "Project source, Bundles, and object payloads": "프로젝트 소스와 저장된 파일",
  "terminal output and runtime console text": "터미널과 콘솔 출력",
  "environment values, cookies, tokens, and authorization headers": "환경 변수, 쿠키, 토큰, 인증 헤더",
  "OIDC claims, private keys, CA PEM, and integration authentication material": "로그인 정보, 비밀 키, 인증서, 연동 자격 증명",
  "request bodies, response bodies, and database application records": "요청과 응답 내용, 데이터베이스 기록"
};

export function SupportBundleDownload({ preview }: { readonly preview: AdminSupportBundlePreview }) {
  const { download, state } = useSupportBundleDownload(preview);

  return (
    <Panel
      title="진단 파일"
      description="도움을 요청할 때 첨부할 수 있는 JSON 파일입니다. 이 기기에만 저장되며 어떤 정보도 자동으로 업로드되지 않습니다."
      actions={<Button type="button" disabled={state === "working"} onClick={() => void download()}>{state === "working" ? "준비 중…" : "진단 파일 다운로드"}</Button>}
    >
      {state === "failed" ? <ConsoleFeedback error>진단 파일을 만들지 못했습니다. 잠시 뒤 다시 시도하세요.</ConsoleFeedback> : null}
      <CollapsibleRoot className="rounded-none border-0 bg-transparent">
        <CollapsibleTrigger className="w-fit justify-start px-0 font-medium hover:bg-transparent hover:underline">파일에 들어가는 정보 보기<CollapsibleIndicator>⌄</CollapsibleIndicator></CollapsibleTrigger>
        <CollapsiblePanel>
          <CollapsibleContent className="grid gap-x-6 gap-y-4 border-t-0 px-0 pb-0 md:grid-cols-2">
            <ItemList items={preview.includes} title="들어가는 정보" />
            <ItemList items={preview.excludes} title="절대 들어가지 않는 정보" />
            <p className="m-0 md:col-span-2">파일 크기는 최대 {formatBytes(preview.maximumBytes)}입니다.</p>
          </CollapsibleContent>
        </CollapsiblePanel>
      </CollapsibleRoot>
    </Panel>
  );
}

function ItemList({ items, title }: { readonly items: readonly string[]; readonly title: string }) {
  return (
    <div className="grid content-start gap-2">
      <h3 className="m-0 text-sm font-semibold text-foreground">{title}</h3>
      <ul className="m-0 grid list-disc gap-1 pl-5">{items.map((item) => <li key={item}>{ITEM_LABELS[item] ?? item}</li>)}</ul>
    </div>
  );
}
