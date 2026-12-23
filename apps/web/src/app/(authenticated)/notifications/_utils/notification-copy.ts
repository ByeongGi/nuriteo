import type { NotificationInboxItem } from "@nuriteo/api-client";

import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";

interface NotificationCopy {
  readonly action?: { readonly href: string; readonly label: string };
  readonly summary: string;
  readonly title: string;
}

type CopyMessages = Messages["accountPages"]["notifications"]["copy"];

// The API sends fixed English text, so known events are worded here by their code.
const EVENT_COPY_KEYS: Readonly<Partial<Record<string, keyof CopyMessages>>> = {
  "access_token.created": "tokenCreated",
  "access_token.revoked": "tokenRevoked",
  "access_token.rotated": "tokenRotated",
  "mfa.enrollment_required": "mfaRequired",
  "organization.invited": "organizationInvited"
};

const EVENT_ACTION_HREFS: Readonly<Partial<Record<keyof CopyMessages, string>>> = {
  mfaRequired: "/account/security"
};

const CLASSIFICATION_COPY_KEYS: Readonly<Record<NotificationInboxItem["classification"], keyof CopyMessages>> = {
  account_access: "accountAccess",
  collaboration: "collaboration",
  critical_security: "criticalSecurity",
  operations: "operations"
};

export function notificationCopy(
  item: Pick<NotificationInboxItem, "classification" | "eventCode">,
  t: Pick<Messages, "accountPages"> = ko
): NotificationCopy {
  const key = EVENT_COPY_KEYS[item.eventCode] ?? CLASSIFICATION_COPY_KEYS[item.classification];
  const copy: { readonly action?: string; readonly summary: string; readonly title: string } =
    t.accountPages.notifications.copy[key];
  const href = EVENT_ACTION_HREFS[key];
  if (href === undefined || copy.action === undefined) return { summary: copy.summary, title: copy.title };
  return { action: { href, label: copy.action }, summary: copy.summary, title: copy.title };
}
