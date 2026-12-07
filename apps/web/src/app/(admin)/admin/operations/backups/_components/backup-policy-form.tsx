"use client";

import type { AdminBackupConsole, AdminBackupPolicyUpdate } from "@nuriteo/api-client";

import { ConsoleFeedback, Row, Rows } from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { useBackupConsole, useRetentionField } from "#src/app/(admin)/admin/operations/backups/_hooks/use-backup-console.ts";
import { Button } from "#src/components/ui/button.tsx";
import { SelectField, TextField } from "#src/components/ui/field.tsx";
import { NumberField } from "#src/components/ui/number-field.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { SegmentedControl } from "#src/components/ui/segmented-control.tsx";
import { UnsavedChangesGuard } from "#src/components/unsaved-changes-guard.tsx";

const TIMEZONE_OPTIONS = [
  { value: "Asia/Seoul", label: "대한민국 표준시 (Asia/Seoul)" },
  { value: "UTC", label: "협정 세계시 (UTC)" },
  { value: "Asia/Tokyo", label: "일본 표준시 (Asia/Tokyo)" },
  { value: "Europe/London", label: "영국 시간 (Europe/London)" },
  { value: "America/New_York", label: "미국 동부 시간 (America/New_York)" }
] as const;

const DRILL_OPTIONS = [
  { value: "off", label: "사용 안 함" },
  { value: "weekly", label: "매주" },
  { value: "monthly", label: "매월" },
  { value: "quarterly", label: "분기마다" }
] as const;

export function BackupPolicyForm({ initial }: { readonly initial: AdminBackupConsole }) {
  const { draft, feedback, isEdited, mutation, savePolicy, setDraft } = useBackupConsole(initial, { items: initial.operations, nextCursor: null });
  const change = (values: Partial<AdminBackupPolicyUpdate>) => setDraft({ ...draft, ...values });

  return (
    <form aria-busy={mutation.isPending} className="grid gap-6" onSubmit={savePolicy}>
      <Panel flush title="백업 일정">
        <Rows>
          <Row title="자동 백업" description={draft.enabled ? "정해진 일정에 따라 백업을 만듭니다." : "새 백업을 자동으로 만들지 않습니다. 이미 만든 백업은 유지됩니다."}>
            <SegmentedControl aria-label="자동 백업" options={[{ value: "enabled", label: "켜기" }, { value: "disabled", label: "끄기" }]} value={draft.enabled ? "enabled" : "disabled"} onValueChange={(value) => change({ enabled: value === "enabled" })} />
          </Row>
          {draft.enabled ? (
            <>
              <NumberRow label="백업 간격" description="마지막 실행부터 다음 백업까지의 시간입니다." unit="시간" value={draft.intervalHours} min={1} max={168} onChange={(intervalHours) => change({ intervalHours })} />
              <Row title="기준 시각" description="사용자가 적은 시간으로 정하면 좋습니다.">
                <TextField className="w-36" label="백업 기준 시각" labelHidden type="time" value={draft.scheduleTime} onChange={(event) => change({ scheduleTime: event.currentTarget.value })} required />
                <SelectField className="w-64 max-w-full" label="백업 기준 시간대" labelHidden options={timeZoneOptions(draft.scheduleTimezone)} value={draft.scheduleTimezone} onValueChange={(scheduleTimezone) => change({ scheduleTimezone })} required />
              </Row>
            </>
          ) : null}
        </Rows>
      </Panel>

      <Panel flush title="보관할 백업 수" description="개수를 넘는 오래된 백업은 삭제 대상이 됩니다. 개수를 줄이면 되돌릴 수 있는 시점도 줄어듭니다.">
        <Rows>
          <RetentionRow label="일간 백업" description="하루에 하나씩 남깁니다." value={draft.dailyRetention} max={365} onChange={(dailyRetention) => change({ dailyRetention })} />
          <RetentionRow label="주간 백업" description="일주일에 하나씩 남깁니다." value={draft.weeklyRetention} max={104} onChange={(weeklyRetention) => change({ weeklyRetention })} />
          <RetentionRow label="월간 백업" description="한 달에 하나씩 남깁니다." value={draft.monthlyRetention} max={120} onChange={(monthlyRetention) => change({ monthlyRetention })} />
          <NumberRow label="실패한 백업 기록" description="원인을 확인할 수 있도록 남겨 둡니다." unit="일" value={draft.failedRetentionDays} min={1} max={90} onChange={(failedRetentionDays) => change({ failedRetentionDays })} />
          <NumberRow label="끝나지 않은 업로드 정리" description="이 시간이 지나도 끝나지 않은 업로드를 지웁니다." unit="시간" value={draft.multipartCleanupHours} min={1} max={168} onChange={(multipartCleanupHours) => change({ multipartCleanupHours })} />
        </Rows>
      </Panel>

      <Panel flush title="경고 기준">
        <Rows>
          <NumberRow label="주의로 표시" description="이 시간 동안 성공한 백업이 없을 때입니다." unit="시간" value={draft.warningAfterHours} min={1} max={720} onChange={(warningAfterHours) => change({ warningAfterHours })} />
          <NumberRow label="긴급으로 표시" description="백업이 연달아 이만큼 실패했을 때입니다." unit="회" value={draft.criticalAfterFailures} min={1} max={100} onChange={(criticalAfterFailures) => change({ criticalAfterFailures })} />
        </Rows>
      </Panel>

      <Panel flush title="정기 복구 훈련" description="백업으로 실제 복구할 수 있는지 별도 공간에서 주기적으로 확인합니다.">
        <Rows>
          <Row title="훈련 주기">
            <SelectField className="w-40" label="복구 훈련 주기" labelHidden options={DRILL_OPTIONS} value={draft.drillFrequency} onValueChange={(drillFrequency) => change({ drillFrequency: drillFrequency as AdminBackupPolicyUpdate["drillFrequency"] })} />
          </Row>
          {draft.drillFrequency === "off" ? null : (
            <Row title="기준 시각">
              <TextField className="w-36" label="복구 훈련 기준 시각" labelHidden type="time" value={draft.drillTime} onChange={(event) => change({ drillTime: event.currentTarget.value })} required />
              <SelectField className="w-64 max-w-full" label="복구 훈련 기준 시간대" labelHidden options={timeZoneOptions(draft.drillTimezone)} value={draft.drillTimezone} onValueChange={(drillTimezone) => change({ drillTimezone })} required />
            </Row>
          )}
        </Rows>
      </Panel>

      {feedback ? <ConsoleFeedback error={feedback.error}>{feedback.text}</ConsoleFeedback> : null}
      <UnsavedChangesGuard when={isEdited} />
      <div className="sticky bottom-0 -mx-1 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border bg-background px-1 py-4">
        <Button type="submit" variant="primary" disabled={mutation.isPending}>{mutation.isPending ? "저장하는 중…" : "백업 설정 저장"}</Button>
        <span className="text-sm text-muted-foreground">{isEdited ? "저장하지 않은 변경이 있습니다. " : ""}최근 관리자 재인증이 필요합니다.</span>
      </div>
    </form>
  );
}

function NumberRow({ description, label, max, min, onChange, unit, value }: {
  readonly description: string;
  readonly label: string;
  readonly max: number;
  readonly min: number;
  readonly onChange: (value: number) => void;
  readonly unit: string;
  readonly value: number;
}) {
  return (
    <Row title={label} description={description}>
      <NumberField className="w-32" label={label} labelHidden value={value} min={min} max={max} onValueChange={(next) => { if (next !== null) onChange(next); }} required />
      <span className="w-8 text-sm text-muted-foreground">{unit}</span>
    </Row>
  );
}

function RetentionRow({ description, label, max, onChange, value }: {
  readonly description: string;
  readonly label: string;
  readonly max: number;
  readonly onChange: (value: number | null) => void;
  readonly value: number | null;
}) {
  const { changeFinite, lastFiniteValue } = useRetentionField(value);
  return (
    <Row title={label} description={description}>
      <SegmentedControl aria-label={`${label} 보관 방식`} options={[{ value: "limited", label: "개수 지정" }, { value: "unlimited", label: "모두 보관" }]} value={value === null ? "unlimited" : "limited"} onValueChange={(mode) => onChange(mode === "unlimited" ? null : lastFiniteValue)} />
      {value === null ? null : (
        <span className="flex items-center gap-2">
          <NumberField className="w-32" label={`${label} 개수`} labelHidden value={value} min={0} max={max} onValueChange={(next) => { if (next !== null) changeFinite(next, onChange); }} required />
          <span className="w-8 text-sm text-muted-foreground">개</span>
        </span>
      )}
    </Row>
  );
}

function timeZoneOptions(current: string): readonly { readonly label: string; readonly value: string }[] {
  return TIMEZONE_OPTIONS.some((option) => option.value === current)
    ? TIMEZONE_OPTIONS
    : [{ value: current, label: current }, ...TIMEZONE_OPTIONS];
}
