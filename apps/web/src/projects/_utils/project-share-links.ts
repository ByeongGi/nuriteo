import type { ProjectShareLink, ProjectShareLinkState, ProjectShareScope } from "@nuriteo/api-client";

import { formatMessage } from "#src/i18n/format.ts";
import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";

export const SHARE_EXPIRY_CHOICES = ["none", "1", "7", "30", "90"] as const;

export type ShareExpiryChoice = (typeof SHARE_EXPIRY_CHOICES)[number];

export function shareExpiryOptions(
  t: Pick<Messages, "projectPanels"> = ko
): readonly { readonly value: ShareExpiryChoice; readonly label: string }[] {
  const s = t.projectPanels.shareLinks;
  return SHARE_EXPIRY_CHOICES.map((value) => ({
    value,
    label: value === "none" ? s.expiryNone : formatMessage(s.expiryDays, { days: value })
  }));
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Turns an expiry choice into the RFC 3339 instant the server expects, in whole seconds. */
export function shareExpiryInstant(choice: ShareExpiryChoice, now: number): string | null {
  if (choice === "none") return null;
  return new Date(now + Number(choice) * DAY_MS).toISOString().replace(/\.\d{3}Z$/u, "Z");
}

export function shareExpiryChoice(value: string): ShareExpiryChoice {
  return SHARE_EXPIRY_CHOICES.find((choice) => choice === value) ?? "none";
}

export function shareLinkUrl(origin: string, token: string): string {
  return `${origin}/share/${token}`;
}

export function shareScopeLabel(scope: ProjectShareScope, t: Pick<Messages, "projectPanels"> = ko): string {
  return scope === "organization"
    ? t.projectPanels.shareLinks.scopeOrganization
    : t.projectPanels.shareLinks.scopeAnyone;
}

const STATE_KEYS = { active: "stateActive", expired: "stateExpired", revoked: "stateRevoked" } as const;

export function shareStateLabel(state: ProjectShareLinkState, t: Pick<Messages, "projectPanels"> = ko): string {
  return t.projectPanels.shareLinks[STATE_KEYS[state]];
}

/** Active links first, then the rest in the server's newest-first order. */
export function sortShareLinks(links: readonly ProjectShareLink[]): ProjectShareLink[] {
  return [...links].sort((left, right) => Number(right.state === "active") - Number(left.state === "active"));
}
