"use client";

import type { AdminBackupConsole } from "@nuriteo/api-client";
import { useState } from "react";

import { ConsoleFeedback, Row, Rows } from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { formatCount } from "#src/app/(admin)/admin/operations/_utils/format.ts";
import { useBackupConsole } from "#src/app/(admin)/admin/operations/backups/_hooks/use-backup-console.ts";
import { Button } from "#src/components/ui/button.tsx";
import { ConfirmationDialog } from "#src/components/ui/confirmation-dialog.tsx";
import { Panel } from "#src/components/ui/panel.tsx";

export function BackupActions({ initial }: { readonly initial: AdminBackupConsole }) {
  const { feedback, mutation, run, state } = useBackupConsole(initial, { items: initial.operations, nextCursor: null });
  const [confirmingPrune, setConfirmingPrune] = useState(false);
  const expired = formatCount(state.pruneCandidates);

  async function prune() {
    await run("prune");
    setConfirmingPrune(false);
  }

  return (
    <>
      {feedback ? <ConsoleFeedback error={feedback.error}>{feedback.text}</ConsoleFeedback> : null}
      <Panel flush title="직접 실행" description="한 번에 하나씩 실행됩니다. 최근 관리자 재인증이 필요합니다.">
        <Rows>
          <Row title="지금 백업" description="현재 데이터로 백업을 하나 만듭니다. 업데이트나 큰 변경 전에 실행하세요.">
            <Button type="button" variant="primary" disabled={mutation.isPending} onClick={() => void run("create")}>지금 백업</Button>
          </Row>
          <Row title="복구 훈련" description="가장 최근 백업을 별도 공간에 복원해 실제로 되돌릴 수 있는지 확인합니다. 운영 중인 데이터는 바뀌지 않습니다.">
            <Button type="button" disabled={mutation.isPending} onClick={() => void run("drill")}>복구 훈련 실행</Button>
          </Row>
        </Rows>
      </Panel>
      {state.pruneCandidates === 0 ? (
        <Panel title="오래된 백업 삭제"><p className="m-0 text-sm text-muted-foreground">보관 기간이 지나 삭제할 백업이 없습니다.</p></Panel>
      ) : (
        <Panel flush title="오래된 백업 삭제" tone="danger">
          <Rows>
            <Row title={`보관 기간이 지난 백업 ${expired}개`} description="삭제한 백업으로는 다시 복구할 수 없습니다. 보관 기간이 남은 백업은 그대로 유지됩니다.">
              <Button type="button" variant="danger" disabled={mutation.isPending} onClick={() => setConfirmingPrune(true)}>{expired}개 삭제</Button>
            </Row>
          </Rows>
        </Panel>
      )}
      <ConfirmationDialog
        open={confirmingPrune}
        busy={mutation.isPending}
        title={`오래된 백업 ${expired}개를 삭제할까요?`}
        description="삭제한 백업은 되살릴 수 없고, 그 시점으로 복구할 수도 없습니다. 보관 기간이 남은 백업은 유지됩니다."
        confirmLabel={mutation.isPending ? "요청하는 중…" : `${expired}개 삭제`}
        onCancel={() => setConfirmingPrune(false)}
        onConfirm={() => void prune()}
      />
    </>
  );
}
