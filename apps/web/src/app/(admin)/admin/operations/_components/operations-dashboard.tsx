import type {
  AdminCleanupQueue,
  AdminDependencyCategory,
  AdminOperations,
  AdminOperationsState,
  AdminUsage
} from "@nuriteo/api-client";
import Link from "next/link";
import type { ReactNode } from "react";

import { Facts, Row, Rows, StatusSummary } from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { SupportBundleDownload } from "#src/app/(admin)/admin/operations/_components/support-bundle-download.tsx";
import { formatAge, formatBytes, formatCount, formatDateTime } from "#src/app/(admin)/admin/operations/_utils/format.ts";
import { Badge } from "#src/components/ui/badge.tsx";
import { Button } from "#src/components/ui/button.tsx";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { Panel } from "#src/components/ui/panel.tsx";

const STATES = {
  nominal: { label: "정상", tone: "success" },
  degraded: { label: "주의", tone: "warning" },
  unavailable: { label: "확인 불가", tone: "danger" }
} as const satisfies Record<AdminOperationsState, { label: string; tone: string }>;

interface Issue {
  readonly action?: ReactNode;
  readonly description: string;
  readonly state: AdminOperationsState;
  readonly title: string;
}

export function OperationsDashboard({ operations }: { readonly operations: AdminOperations }) {
  const issues = findIssues(operations);
  const overall = STATES[operations.overallState];
  return (
    <Page>
      <PageHeader title="운영 현황" description="서비스에 문제가 있는지, 지금 할 일이 있는지 확인합니다." />

      <StatusSummary
        badge={overall.label}
        tone={overall.tone}
        title={operations.overallState === "nominal" ? "서비스가 정상으로 작동하고 있습니다" : "확인이 필요한 문제가 있습니다"}
        description={<>{operations.overallState === "nominal" ? "데이터베이스, 파일 저장과 정리에 문제가 없습니다." : "아래 항목부터 확인하세요."} <time dateTime={operations.generatedAt}>{formatDateTime(operations.generatedAt)} 한국 시간 기준</time></>}
      />

      {issues.length > 0 ? (
        <Panel flush title="확인이 필요한 항목" description="상세 엔드포인트, 자격 증명과 내부 오류 내용은 표시하지 않습니다. 자세한 원인은 서버 로그에서 확인하세요.">
          <Rows>
            {issues.map((issue) => (
              <Row key={issue.title} title={<><StateBadge state={issue.state} /><span>{issue.title}</span></>} description={issue.description}>{issue.action}</Row>
            ))}
          </Rows>
        </Panel>
      ) : null}

      <Panel
        flush
        title="점검 항목"
        footer={<>
          <span>백업과 이메일 전송 상태는 이 결과에 포함되지 않습니다.</span>
          <span className="flex flex-wrap gap-2">
            <Button render={<Link href="/admin/operations/backups" />}>백업 확인</Button>
            <Button render={<Link href="/admin/operations/email-deliveries" />}>이메일 확인</Button>
          </span>
        </>}
      >
        <Rows>
          <Row title="데이터베이스와 오브젝트 스토리지" description="프로젝트와 계정을 저장하는 데 꼭 필요한 연결입니다."><StateBadge state={operations.dependencies.state} /></Row>
          <Row title="불필요한 파일 정리" description={cleanupDescription(operations.cleanup)}>
            <Button render={<Link href="/admin/operations/storage-cleanup" />}>정리 대상 보기</Button>
            <StateBadge state={operations.cleanup.state} />
          </Row>
        </Rows>
      </Panel>

      <Panel title="사용량">
        <Usage usage={operations.usage} />
      </Panel>

      <SupportBundleDownload preview={operations.supportBundle} />
    </Page>
  );
}

function StateBadge({ state }: { readonly state: AdminOperationsState }) {
  return <Badge size="sm" tone={STATES[state].tone} variant="status">{STATES[state].label}</Badge>;
}

function Usage({ usage }: { readonly usage: AdminUsage }) {
  if (usage.state === "unavailable") return <p className="m-0 text-sm text-muted-foreground">사용량을 집계하지 못했습니다. 잠시 뒤 새로 고치세요.</p>;
  return (
    <>
      <Facts items={[
        { label: "사용자", value: count(usage.activeUsers, "명") },
        { label: "조직", value: count(usage.activeOrganizations, "개") },
        { label: "프로젝트", value: count(usage.activeProjects, "개") },
        { label: "저장된 프로젝트 버전", value: count(usage.verifiedBundles, "개") },
        { label: "사용 중인 저장 공간", value: bytes(usage.trackedPhysicalBytes) },
        { label: "업로드용으로 확보한 공간", value: bytes(usage.reservedBytes) }
      ]} />
      <p className="m-0 text-sm text-muted-foreground">NURITEO가 기록한 크기입니다. 스토리지 업체의 청구 용량과 다를 수 있습니다.</p>
    </>
  );
}

function findIssues({ cleanup, dependencies, usage }: AdminOperations): readonly Issue[] {
  const issues: Issue[] = [];
  if (dependencies.state !== "nominal") {
    issues.push({ state: dependencies.state, ...dependencyIssue(dependencies.category) });
  }
  if (cleanup.state !== "nominal") {
    issues.push({
      state: cleanup.state,
      title: cleanup.state === "unavailable" ? "파일 정리 상태를 확인할 수 없습니다" : "불필요한 파일 정리가 밀려 있습니다",
      description: cleanup.state === "unavailable"
        ? "데이터베이스 연결을 확인한 뒤 새로 고치세요."
        : `${cleanupDescription(cleanup)} 오브젝트 스토리지 연결과 서버 로그를 확인하세요.`
    });
  }
  if (usage.state !== "nominal") {
    issues.push({ state: usage.state, title: "사용량을 집계하지 못했습니다", description: "서비스 이용에는 영향이 없습니다. 잠시 뒤 새로 고치세요." });
  }
  return issues;
}

function cleanupDescription(cleanup: AdminCleanupQueue): string {
  if (cleanup.state === "unavailable") return "작업 상태를 불러오지 못했습니다.";
  const counts = [
    ["실패", cleanup.failedCount], ["재시도 대기", cleanup.retryCount], ["실행 중", cleanup.runningCount], ["대기", cleanup.queueDepth]
  ] as const;
  const active = counts.filter(([, value]) => value !== null && value > 0).map(([label, value]) => `${label} ${formatCount(value ?? 0)}개`);
  if (active.length === 0) return "밀린 작업이 없습니다.";
  const age = cleanup.oldestEligibleAgeSeconds;
  return `${active.join(", ")}.${age === null ? "" : ` 가장 오래된 작업은 ${formatAge(age)}째 기다리고 있습니다.`}`;
}

function dependencyIssue(category: AdminDependencyCategory | null): { readonly description: string; readonly title: string } {
  if (category === null) return { title: "필수 서비스 상태를 확인할 수 없습니다", description: "잠시 뒤 새로 고치고, 계속되면 서버 로그를 확인하세요." };
  const messages: Record<AdminDependencyCategory, readonly [title: string, description: string]> = {
    configuration: ["필수 서비스 점검이 설정되지 않았습니다", "서버 실행 설정을 확인한 뒤 다시 시작하세요."],
    capacity: ["점검 요청이 몰려 상태를 확인하지 못했습니다", "잠시 뒤 새로 고치세요."],
    deadline: ["필수 서비스가 제때 응답하지 않았습니다", "데이터베이스와 오브젝트 스토리지의 부하와 네트워크를 확인하세요."],
    database_timeout: ["데이터베이스가 제때 응답하지 않았습니다", "데이터베이스 부하와 네트워크를 확인하세요."],
    database: ["데이터베이스에 연결할 수 없습니다", "데이터베이스가 실행 중인지, 접속 설정이 맞는지 확인하세요."],
    schema_pending: ["데이터베이스 업데이트가 남아 있습니다", "현재 버전의 데이터베이스 마이그레이션을 실행하세요."],
    schema_dirty: ["데이터베이스 업데이트가 중간에 멈췄습니다", "중단된 마이그레이션을 해결한 뒤 서버를 다시 시작하세요."],
    schema_checksum_mismatch: ["데이터베이스 업데이트 기록이 현재 버전과 다릅니다", "공식 릴리스가 맞는지 확인하고, 필요하면 백업에서 복구하세요."],
    schema_unsupported: ["데이터베이스가 설치된 서버보다 새 버전입니다", "데이터베이스와 맞는 서버 버전을 설치하세요."],
    object_storage_timeout: ["오브젝트 스토리지가 제때 응답하지 않았습니다", "스토리지 서버의 부하와 네트워크를 확인하세요."],
    object_storage: ["오브젝트 스토리지에 연결할 수 없습니다", "스토리지 서버가 실행 중인지, 주소와 접속 키가 맞는지 확인하세요."]
  };
  const [title, description] = messages[category];
  return { title, description };
}

function count(value: number | null, unit: string): string {
  return value === null ? "확인 불가" : `${formatCount(value)}${unit}`;
}

function bytes(value: string | null): string {
  return value === null ? "확인 불가" : formatBytes(value);
}
