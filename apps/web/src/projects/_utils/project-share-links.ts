import type { ProjectShareLink, ProjectShareLinkState, ProjectShareScope } from "@nuriteo/api-client";

export const SHARE_EXPIRY_OPTIONS = [
  { value: "none", label: "만료 없음" },
  { value: "1", label: "1일 뒤" },
  { value: "7", label: "7일 뒤" },
  { value: "30", label: "30일 뒤" },
  { value: "90", label: "90일 뒤" }
] as const;

export type ShareExpiryChoice = (typeof SHARE_EXPIRY_OPTIONS)[number]["value"];

const DAY_MS = 24 * 60 * 60 * 1000;

/** Turns an expiry choice into the RFC 3339 instant the server expects, in whole seconds. */
export function shareExpiryInstant(choice: ShareExpiryChoice, now: number): string | null {
  if (choice === "none") return null;
  return new Date(now + Number(choice) * DAY_MS).toISOString().replace(/\.\d{3}Z$/u, "Z");
}

export function shareExpiryChoice(value: string): ShareExpiryChoice {
  return SHARE_EXPIRY_OPTIONS.find((option) => option.value === value)?.value ?? "none";
}

export function shareLinkUrl(origin: string, token: string): string {
  return `${origin}/share/${token}`;
}

export function shareScopeLabel(scope: ProjectShareScope): string {
  return scope === "organization" ? "조직 멤버만" : "링크가 있는 누구나";
}

export function shareStateLabel(state: ProjectShareLinkState): string {
  if (state === "active") return "사용 중";
  if (state === "expired") return "만료됨";
  return "폐기됨";
}

/** Active links first, then the rest in the server's newest-first order. */
export function sortShareLinks(links: readonly ProjectShareLink[]): ProjectShareLink[] {
  return [...links].sort((left, right) => Number(right.state === "active") - Number(left.state === "active"));
}
