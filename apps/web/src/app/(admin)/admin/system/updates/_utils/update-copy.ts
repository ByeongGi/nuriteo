import type { AdminUpdateBlocker } from "#src/app/(admin)/admin/system/updates/_utils/update-model.ts";

const VALUES: Readonly<Record<string, string>> = {
  "already-current": "모두 적용됨",
  "complete digest-pinned release set": "검증된 공식 이미지 묶음만 사용",
  "forward-only exact-prefix": "순서대로만 적용하고 이전 버전으로 되돌리지 않음",
  "partially-applied": "일부만 적용됨",
  "read-in-place; rewrite forbidden": "저장된 파일을 옮기거나 다시 쓰지 않음",
  "self-hosted-v1-rc-lineage": "자체 호스팅 v1 (RC)",
  "stop-before-mutation": "문제가 있으면 데이터를 바꾸기 전에 중단",
  "upgrade-required": "적용할 업데이트 있음"
};

const BLOCKERS: Readonly<Record<string, readonly [title: string, action: string]>> = {
  "configuration-registry": ["저장된 설정이 이 버전과 맞지 않습니다", "지원되는 설정 상태로 복구한 뒤 다시 확인하세요."],
  "database-operation": ["데이터베이스를 확인하지 못했습니다", "데이터베이스 연결을 복구한 뒤 다시 확인하세요."],
  "fresh-database": ["업데이트할 수 있는 기존 설치가 없습니다", "업데이트 대신 새로 설치하는 절차를 따르세요."],
  manifest: ["설치된 서버 파일이 올바르지 않습니다", "공식 릴리스를 다시 설치한 뒤 확인하세요."],
  "schema-checksum-mismatch": ["데이터베이스 업데이트 기록이 공식 릴리스와 다릅니다", "공식 기록으로 복구하세요. 이 검사를 건너뛰지 마세요."],
  "schema-dirty": ["이전 데이터베이스 업데이트가 중간에 멈췄습니다", "중단된 마이그레이션을 먼저 해결하세요."],
  "schema-source-unsupported": ["지금 버전에서 바로 업데이트할 수 없습니다", "중간 버전을 순서대로 거쳐 업데이트하세요."],
  "schema-unsupported": ["데이터베이스가 설치된 서버보다 새 버전입니다", "맞는 서버 버전을 설치하거나 백업에서 전체 복구하세요."]
};

export function updateValueLabel(value: string): string {
  return VALUES[value] ?? value;
}

export function blockerCopy(blocker: AdminUpdateBlocker): { readonly action: string; readonly title: string } {
  const [title, action] = BLOCKERS[blocker.code] ?? [blocker.summary, blocker.operatorAction];
  return { title, action };
}
