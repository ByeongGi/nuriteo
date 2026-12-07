import type { AdminPolicyImpact, AdminSetting, AdminSettingValue } from "@nuriteo/api-client";

import { formatBytes, formatCount, formatDuration } from "#src/app/(admin)/admin/operations/_utils/format.ts";

export interface SettingDescriptor {
  readonly description: string;
  readonly label: string;
  readonly unit?: "%" | "개" | "단계" | "바이트" | "밀리초" | "분" | "시간" | "일";
}

export const SETTING_CATEGORIES = [
  { value: "security", label: "보안" },
  { value: "identity", label: "로그인과 초대" },
  { value: "token", label: "액세스 토큰" },
  { value: "workspace", label: "저장 용량" },
  { value: "project", label: "프로젝트 크기" },
  { value: "runtime", label: "프로젝트 실행" },
  { value: "object_storage", label: "파일 저장과 정리" },
  { value: "notification", label: "알림" },
  { value: "audit", label: "감사 로그" },
  { value: "smtp", label: "이메일 발송 (SMTP)" },
  { value: "unsupported", label: "업데이트 필요" }
] as const;

const DESCRIPTORS: Readonly<Record<string, SettingDescriptor>> = {
  "audit.retention_days": { label: "감사 로그 보관 기간", description: "기간이 지난 기록은 자동으로 삭제됩니다.", unit: "일" },
  "invitations.default_expiry_hours": { label: "초대 유효 기간", description: "새 초대 링크를 사용할 수 있는 기간입니다.", unit: "시간" },
  "notifications.general_retention_days": { label: "일반 알림 보관 기간", description: "앱 안의 일반 알림을 보관하는 기간입니다.", unit: "일" },
  "notifications.security_retention_days": { label: "보안 알림 보관 기간", description: "로그인, 비밀번호 같은 보안 알림을 보관하는 기간입니다.", unit: "일" },
  "object_storage.gc.batch_size": { label: "한 번에 정리할 파일 수", description: "늘리면 빨리 비워지지만 저장소 부하가 커집니다.", unit: "개" },
  "object_storage.gc.enabled": { label: "쓰지 않는 파일 자동 정리", description: "어디에서도 쓰지 않는 파일을 보관 기간이 지난 뒤 삭제합니다." },
  "object_storage.gc.grace_period_hours": { label: "삭제 전 보관 기간", description: "쓰지 않게 된 파일을 삭제하기 전까지 남겨 두는 시간입니다.", unit: "시간" },
  "object_storage.gc.interval_hours": { label: "자동 정리 간격", description: "쓰지 않는 파일을 찾아 정리하는 주기입니다.", unit: "시간" },
  "object_storage.multipart.browser_concurrency": { label: "동시에 올리는 조각 수", description: "큰 파일을 나눠 올릴 때 브라우저가 동시에 보내는 개수입니다.", unit: "개" },
  "object_storage.multipart.incomplete_cleanup_hours": { label: "끝나지 않은 업로드 정리", description: "이 시간이 지나도 끝나지 않은 업로드를 삭제합니다.", unit: "시간" },
  "object_storage.multipart.part_size_bytes": { label: "업로드 조각 크기", description: "큰 파일을 나눠 올릴 때 조각 하나의 크기입니다.", unit: "바이트" },
  "object_storage.payload_max_bytes": { label: "한 번에 저장할 수 있는 최대 크기", description: "프로젝트를 한 번 저장할 때 허용하는 전체 크기입니다.", unit: "바이트" },
  "object_storage.presign_download_expiry_minutes": { label: "다운로드 링크 유효 시간", description: "파일을 내려받는 임시 링크를 사용할 수 있는 시간입니다.", unit: "분" },
  "object_storage.presign_upload_expiry_minutes": { label: "업로드 링크 유효 시간", description: "파일을 올리는 임시 링크를 사용할 수 있는 시간입니다.", unit: "분" },
  "object_storage.single_put_max_bytes": { label: "나누지 않고 올릴 최대 크기", description: "이보다 큰 파일은 여러 조각으로 나눠 올립니다.", unit: "바이트" },
  "projects.file_count_max": { label: "프로젝트 파일 수 제한", description: "프로젝트 하나에 넣을 수 있는 파일 수입니다.", unit: "개" },
  "projects.path_depth_max": { label: "폴더 깊이 제한", description: "폴더 안에 폴더를 몇 단계까지 만들 수 있는지 정합니다.", unit: "단계" },
  "projects.path_length_max_bytes": { label: "파일 경로 길이 제한", description: "폴더 이름을 포함한 전체 경로의 길이입니다.", unit: "바이트" },
  "projects.single_file_max_bytes": { label: "파일 하나의 최대 크기", description: "이보다 큰 파일은 프로젝트에 넣을 수 없습니다.", unit: "바이트" },
  "projects.source_max_bytes": { label: "프로젝트 전체 크기 제한", description: "프로젝트 하나의 모든 파일을 더한 크기입니다.", unit: "바이트" },
  "runtime.network.default": { label: "새 실행 환경의 네트워크", description: "프로젝트를 실행할 때 외부 네트워크에 연결할 수 있는지 정합니다." },
  "security.mfa_enforcement": { label: "2단계 인증 필수 대상", description: "누가 2단계 인증을 등록해야 하는지 정합니다." },
  "security.mfa_grace_period_days": { label: "2단계 인증 등록 기한", description: "필수 대상이 된 뒤 등록할 때까지 기다리는 기간입니다.", unit: "일" },
  "security.reauthentication_window_minutes": { label: "관리자 재인증 유지 시간", description: "중요한 변경을 할 때 이 시간 안에 로그인했다면 다시 묻지 않습니다.", unit: "분" },
  "sessions.absolute_timeout_minutes": { label: "로그인 최대 유지 기간", description: "계속 사용하더라도 이 기간이 지나면 다시 로그인해야 합니다.", unit: "분" },
  "sessions.idle_timeout_minutes": { label: "사용하지 않을 때 로그인 유지 기간", description: "이 기간 동안 사용하지 않으면 자동으로 로그아웃됩니다.", unit: "분" },
  "smtp.enabled": { label: "이메일 발송", description: "초대와 알림을 이메일로 보냅니다." },
  "smtp.from_address": { label: "보내는 주소", description: "받는 사람에게 표시되는 이메일 주소입니다." },
  "smtp.from_name": { label: "보내는 이름", description: "받는 사람에게 표시되는 이름입니다." },
  "smtp.host": { label: "메일 서버 주소", description: "이메일을 전달할 SMTP 서버입니다." },
  "smtp.port": { label: "메일 서버 포트", description: "SMTP 서버의 포트 번호입니다." },
  "smtp.preflight_timeout_ms": { label: "연결 확인 제한 시간", description: "메일 서버의 응답을 기다리는 시간입니다.", unit: "밀리초" },
  "smtp.security": { label: "연결 보안", description: "메일 서버와 통신을 암호화하는 방식입니다." },
  "tokens.default_expiry_days": { label: "토큰 기본 유효 기간", description: "새 액세스 토큰을 만들 때 먼저 제안하는 기간입니다.", unit: "일" },
  "tokens.maximum_expiry_days": { label: "토큰 최대 유효 기간", description: "액세스 토큰에 지정할 수 있는 가장 긴 기간입니다.", unit: "일" },
  "workspace.organization_default_quota_bytes": { label: "조직 기본 용량", description: "조직 워크스페이스가 사용할 수 있는 저장 공간입니다.", unit: "바이트" },
  "workspace.personal_default_quota_bytes": { label: "개인 기본 용량", description: "개인 워크스페이스가 사용할 수 있는 저장 공간입니다.", unit: "바이트" },
  "workspace.quota_critical_percent": { label: "용량 긴급 알림 기준", description: "사용량이 이 비율을 넘으면 긴급으로 알립니다.", unit: "%" },
  "workspace.quota_limit_percent": { label: "저장 차단 기준", description: "사용량이 이 비율에 이르면 새로 저장할 수 없습니다.", unit: "%" },
  "workspace.quota_warning_percent": { label: "용량 주의 알림 기준", description: "사용량이 이 비율을 넘으면 주의로 알립니다.", unit: "%" }
};

const CHOICES: Readonly<Record<string, string>> = {
  administrators: "관리자만",
  all_local_users: "비밀번호로 로그인하는 모든 사용자",
  browser_direct: "외부 연결 허용",
  "implicit-tls": "처음부터 암호화 (TLS)",
  off: "사용 안 함",
  runtime_offline: "외부 연결 차단",
  starttls: "연결 후 암호화 (STARTTLS)"
};

export function settingCategory(setting: AdminSetting): string {
  if (setting.policyCategory !== null) return setting.policyCategory;
  return setting.key.startsWith("smtp.") ? "smtp" : "unsupported";
}

export function settingDescriptor(setting: AdminSetting): SettingDescriptor {
  return DESCRIPTORS[setting.key] ?? { label: setting.key, description: "이 웹 버전에 아직 설명이 없는 설정입니다." };
}

export function choiceLabel(value: string): string {
  return CHOICES[value] ?? value;
}

export function settingValueLabel(setting: AdminSetting, value: AdminSettingValue): string {
  if (value === null) return "제한 없음";
  if (typeof value === "boolean") return value ? "사용" : "사용 안 함";
  if (typeof value === "string") return choiceLabel(value);
  const { unit } = settingDescriptor(setting);
  return readableAmount(value, unit) ?? (setting.key === "smtp.port" ? String(value) : `${formatCount(value)}${unit ?? ""}`);
}

/** Large raw units are hard to judge, so 43200분 also reads as 30일. */
export function readableAmount(value: number, unit: SettingDescriptor["unit"]): string | undefined {
  if (!Number.isSafeInteger(value) || value <= 0) return undefined;
  if (unit === "바이트" && value >= 1024) return formatBytes(value);
  if (unit === "분" && value >= 60 && value % 60 === 0) return formatDuration(value * 60);
  if (unit === "시간" && value >= 24 && value % 24 === 0) return formatDuration(value * 3_600);
  return undefined;
}

export function applyScopeLabel(scope: AdminPolicyImpact["applyScope"]): string {
  const labels: Record<AdminPolicyImpact["applyScope"], string> = {
    immediate: "저장하면 바로",
    new_operations: "저장한 뒤 새로 하는 작업부터",
    new_resources: "저장한 뒤 새로 만드는 항목부터",
    next_sweep: "다음 자동 정리부터",
    server_restart: "서버를 다시 시작한 뒤"
  };
  return labels[scope];
}

export function applyModeLabel(mode: AdminSetting["applyMode"]): string {
  if (mode === "live") return "바로 적용";
  if (mode === "new_runtime") return "새로 실행하는 프로젝트부터 적용";
  return "서버를 다시 시작하면 적용";
}
