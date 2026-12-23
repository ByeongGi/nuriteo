"use client";

import type { NotificationPreferences } from "@nuriteo/api-client";
import { tv } from "tailwind-variants";

import { useNotificationPreferencesForm } from "@/app/(authenticated)/account/notifications/_hooks/use-notification-preferences-form.ts";
import { SystemStateFeedback, SystemStateMessage } from "@/app/_components/system-state-message.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { PageForm } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { SectionHeader } from "@/components/ui/section-header.tsx";
import { SwitchField } from "@/components/ui/switch.tsx";
import { UnsavedChangesGuard } from "@/components/unsaved-changes-guard.tsx";
import { useMessages } from "@/i18n/i18n-provider.tsx";

const notificationPreferencesStyles = tv({
  slots: {
    form: "grid gap-4",
    rows: "divide-y divide-border",
    row: "px-5 py-4 max-[48rem]:px-4",
    always: "flex items-center justify-between gap-4 text-sm",
    copy: "grid min-w-0 gap-1",
    label: "font-medium leading-5 text-foreground",
    description: "text-xs leading-relaxed text-subtle-foreground"
  }
});

const OPTIONAL_EMAILS = ["accountAccess", "collaboration", "operations"] as const;

export function NotificationPreferencesForm({
  initialPreferences
}: Readonly<{
  initialPreferences: NotificationPreferences;
}>) {
  const { feedback, isEdited, isPending, markEdited, preferences, save } =
    useNotificationPreferencesForm(initialPreferences);
  const m = useMessages().accountPages.notificationPreferences;
  const styles = notificationPreferencesStyles();

  return (
    <>
      <SectionHeader title={m.title} description={m.description} />
      <PageForm>
        {preferences.smtpConfigured ? null : <SystemStateMessage tone="warning">{m.smtpMissing}</SystemStateMessage>}
        <form className={styles.form()} onSubmit={save} aria-busy={isPending}>
          <Panel flush>
            <div className={styles.rows()}>
              <div className={styles.row({ className: styles.always() })}>
                <span className={styles.copy()}>
                  <span className={styles.label()}>{m.criticalLabel}</span>
                  <span className={styles.description()}>{m.criticalDescription}</span>
                </span>
                <Badge size="sm" variant="status">
                  {m.alwaysOn}
                </Badge>
              </div>
              {OPTIONAL_EMAILS.map((name) => (
                <div className={styles.row()} key={name}>
                  <SwitchField
                    name={name}
                    label={m.emails[name].label}
                    description={m.emails[name].description}
                    defaultChecked={initialPreferences[name]}
                    onCheckedChange={markEdited}
                  />
                </div>
              ))}
            </div>
          </Panel>
          <UnsavedChangesGuard when={isEdited} />
          <SystemStateFeedback feedback={feedback} />
          <div>
            <Button type="submit" variant="primary" disabled={isPending}>
              {isPending ? m.saving : m.save}
            </Button>
          </div>
        </form>
      </PageForm>
    </>
  );
}
