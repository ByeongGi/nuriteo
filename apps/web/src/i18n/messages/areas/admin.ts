import { defineMessages } from "#src/i18n/define-messages.ts";
import { auditLog } from "#src/i18n/messages/areas/admin/audit-log.ts";
import { backups } from "#src/i18n/messages/areas/admin/backups.ts";
import { common } from "#src/i18n/messages/areas/admin/common.ts";
import { emailDeliveries } from "#src/i18n/messages/areas/admin/email-deliveries.ts";
import { format } from "#src/i18n/messages/areas/admin/format.ts";
import { gitProviders } from "#src/i18n/messages/areas/admin/git-providers.ts";
import { integrations } from "#src/i18n/messages/areas/admin/integrations.ts";
import { invitations } from "#src/i18n/messages/areas/admin/invitations.ts";
import { maintenance } from "#src/i18n/messages/areas/admin/maintenance.ts";
import { mfaPolicy } from "#src/i18n/messages/areas/admin/mfa-policy.ts";
import { oidcProviders } from "#src/i18n/messages/areas/admin/oidc-providers.ts";
import { operations } from "#src/i18n/messages/areas/admin/operations.ts";
import { pages } from "#src/i18n/messages/areas/admin/pages.ts";
import { registries } from "#src/i18n/messages/areas/admin/registries.ts";
import { settings } from "#src/i18n/messages/areas/admin/settings.ts";
import { shell } from "#src/i18n/messages/areas/admin/shell.ts";
import { storageCleanup } from "#src/i18n/messages/areas/admin/storage-cleanup.ts";
import { updates } from "#src/i18n/messages/areas/admin/updates.ts";

/** Admin console text, one module per screen under ./admin. */
export const admin = defineMessages(
  {
    auditLog: auditLog.ko,
    backups: backups.ko,
    common: common.ko,
    emailDeliveries: emailDeliveries.ko,
    format: format.ko,
    gitProviders: gitProviders.ko,
    integrations: integrations.ko,
    invitations: invitations.ko,
    maintenance: maintenance.ko,
    mfaPolicy: mfaPolicy.ko,
    oidcProviders: oidcProviders.ko,
    operations: operations.ko,
    pages: pages.ko,
    registries: registries.ko,
    settings: settings.ko,
    shell: shell.ko,
    storageCleanup: storageCleanup.ko,
    updates: updates.ko
  },
  {
    auditLog: auditLog.en,
    backups: backups.en,
    common: common.en,
    emailDeliveries: emailDeliveries.en,
    format: format.en,
    gitProviders: gitProviders.en,
    integrations: integrations.en,
    invitations: invitations.en,
    maintenance: maintenance.en,
    mfaPolicy: mfaPolicy.en,
    oidcProviders: oidcProviders.en,
    operations: operations.en,
    pages: pages.en,
    registries: registries.en,
    settings: settings.en,
    shell: shell.en,
    storageCleanup: storageCleanup.en,
    updates: updates.en
  }
);
