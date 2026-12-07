"use client";

import type { ReactNode } from "react";

import { mfaSecurityStyles } from "@/app/(public)/mfa/_components/security.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { CheckboxField } from "@/components/ui/checkbox.tsx";

export function MfaRecoveryCodes({ codes, feedback, onCopy, onFinish, saved, setSaved }: Readonly<{
  codes: readonly string[];
  feedback: ReactNode;
  onCopy: () => void;
  onFinish: () => void;
  saved: boolean;
  setSaved: (saved: boolean) => void;
}>) {
  const styles = mfaSecurityStyles();
  return (
    <div className={styles.stack()}>
      <p className={styles.text()}>
        휴대폰을 잃어버렸을 때 인증 앱 대신 쓰는 코드입니다. 이 코드는 <strong className="text-foreground">지금 한 번만 표시됩니다.</strong> 비밀번호 관리자처럼 안전한 곳에 저장하세요.
      </p>
      <ul className={styles.recoveryList()} aria-label="복구 코드">
        {codes.map((code) => <li key={code}><code className={styles.recoveryCode()}>{code}</code></li>)}
      </ul>
      {feedback}
      <CheckboxField
        checked={saved}
        label="모든 복구 코드를 안전한 곳에 저장했습니다"
        description={saved ? undefined : "코드를 복사하거나 직접 저장한 뒤 선택하면 완료할 수 있습니다."}
        onCheckedChange={setSaved}
      />
      <div className={styles.actions()}>
        <Button variant={saved ? "secondary" : "primary"} onClick={onCopy}>모든 코드 복사</Button>
        <Button variant={saved ? "primary" : "secondary"} disabled={!saved} onClick={onFinish}>완료</Button>
      </div>
    </div>
  );
}
