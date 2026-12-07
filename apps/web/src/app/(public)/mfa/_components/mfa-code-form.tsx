"use client";

import { useState } from "react";
import type { FormEvent, ReactNode } from "react";

import { mfaSecurityStyles } from "@/app/(public)/mfa/_components/security.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { TextField } from "@/components/ui/field.tsx";

/** Asks for the app code first; the recovery code is the way in when the phone is gone. */
export function MfaCodeForm({ feedback, onSubmit, pending, recoveryCodesRemaining }: Readonly<{
  feedback: ReactNode;
  onSubmit: (event: FormEvent<HTMLFormElement>, recovery: boolean) => void;
  pending: boolean;
  recoveryCodesRemaining: number;
}>) {
  const [recovery, setRecovery] = useState(false);
  const styles = mfaSecurityStyles();

  return (
    <form className={styles.form()} key={recovery ? "recovery" : "app"} onSubmit={(event) => onSubmit(event, recovery)} aria-busy={pending}>
      {recovery ? (
        <TextField
          controlClassName="font-mono"
          label="복구 코드"
          description={`남은 코드는 ${recoveryCodesRemaining}개이며 한 번 쓴 코드는 다시 쓸 수 없습니다. 사용하면 다른 기기에서 로그아웃되고, 중요한 변경에는 다시 인증해야 합니다.`}
          name="code"
          autoCapitalize="off"
          autoComplete="off"
          minLength={6}
          maxLength={128}
          required
        />
      ) : (
        <TextField controlClassName={styles.code()} label="6자리 인증 코드" description="인증 앱을 열어 지금 표시된 숫자를 입력하세요." name="code" inputMode="numeric" autoComplete="one-time-code" minLength={6} maxLength={128} required />
      )}
      {feedback}
      <Button type="submit" variant="primary" disabled={pending}>{codeSubmitLabel(pending, recovery)}</Button>
      <Button type="button" variant="ghost" disabled={pending} onClick={() => setRecovery((current) => !current)}>
        {recovery ? "인증 앱 코드 사용" : "휴대폰이 없나요? 복구 코드 사용"}
      </Button>
    </form>
  );
}

function codeSubmitLabel(pending: boolean, recovery: boolean): string {
  if (pending) return "확인 중…";
  return recovery ? "복구 코드로 확인" : "코드 확인";
}
