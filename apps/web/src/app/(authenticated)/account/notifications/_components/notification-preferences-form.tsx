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

const optionalEmails = [
  { description: "비밀번호, 2단계 인증, 멤버 권한이 바뀌었을 때", label: "계정과 접근", name: "accountAccess" },
  { description: "초대를 받거나 함께 쓰는 프로젝트가 바뀌었을 때", label: "협업", name: "collaboration" },
  { description: "서버 상태나 메일 발송에 문제가 생겼을 때. 서버 관리자에게만 보냅니다.", label: "서버 운영", name: "operations" }
] as const;

export function NotificationPreferencesForm({ initialPreferences }: Readonly<{
  initialPreferences: NotificationPreferences;
}>) {
  const { feedback, isEdited, isPending, markEdited, preferences, save } = useNotificationPreferencesForm(initialPreferences);
  const styles = notificationPreferencesStyles();

  return (
    <>
      <SectionHeader title="이메일 알림" description="이메일로도 받을 소식을 고르세요. 알림함에는 선택과 관계없이 모두 도착합니다." />
      <PageForm>
        {preferences.smtpConfigured ? null : (
          <SystemStateMessage tone="warning">지금은 이메일이 발송되지 않습니다. 이 서버에 메일 발송이 아직 준비되지 않았습니다. 여기서 고른 내용은 저장되고, 준비되면 그대로 적용됩니다.</SystemStateMessage>
        )}
        <form className={styles.form()} onSubmit={save} aria-busy={isPending}>
          <Panel flush>
            <div className={styles.rows()}>
              <div className={styles.row({ className: styles.always() })}>
                <span className={styles.copy()}>
                  <span className={styles.label()}>중요 보안</span>
                  <span className={styles.description()}>계정을 지키는 데 꼭 필요한 소식이라 끌 수 없습니다.</span>
                </span>
                <Badge size="sm" variant="status">항상 받음</Badge>
              </div>
              {optionalEmails.map((email) => (
                <div className={styles.row()} key={email.name}>
                  <SwitchField name={email.name} label={email.label} description={email.description} defaultChecked={initialPreferences[email.name]} onCheckedChange={markEdited} />
                </div>
              ))}
            </div>
          </Panel>
          <UnsavedChangesGuard when={isEdited} />
          <SystemStateFeedback feedback={feedback} />
          <div><Button type="submit" variant="primary" disabled={isPending}>{isPending ? "저장 중…" : "알림 설정 저장"}</Button></div>
        </form>
      </PageForm>
    </>
  );
}
