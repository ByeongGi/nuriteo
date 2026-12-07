"use client";

import type { MfaEnrollmentStart } from "@nuriteo/api-client";
import { useMemo } from "react";
import type { FormEvent, ReactNode } from "react";

import { mfaSecurityStyles } from "@/app/(public)/mfa/_components/security.styles.ts";
import { Button } from "#src/components/ui/button.tsx";
import { TextField } from "#src/components/ui/field.tsx";
import { createQrMatrix } from "#src/lib/qr-matrix.ts";

export interface MfaEnrollmentPanelProps {
  readonly enrollment: MfaEnrollmentStart;
  readonly feedback: ReactNode;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  readonly pending: boolean;
}

export function MfaEnrollmentPanel({ enrollment, feedback, pending, onSubmit }: MfaEnrollmentPanelProps) {
  const matrix = useMemo(() => createQrMatrix(enrollment.provisioningUri), [enrollment.provisioningUri]);
  const styles = mfaSecurityStyles();
  return (
    <ol className={styles.steps()}>
      <li className={styles.step()}>
        <p className={styles.stepTitle()}>1. 인증 앱으로 QR 코드를 스캔하세요</p>
        <p className={styles.text()}>Google Authenticator, Microsoft Authenticator, 1Password 같은 앱을 쓸 수 있습니다.</p>
        <QrCode className={styles.qr()} matrix={matrix} />
        <div className={styles.manual()}>
          <span>스캔할 수 없다면 앱에 이 키를 입력하세요. 지금 한 번만 표시됩니다.</span>
          <code className={styles.secret()}>{enrollment.manualSecret}</code>
        </div>
      </li>
      <li className={styles.step()}>
        <p className={styles.stepTitle()}>2. 앱에 나온 숫자를 입력하세요</p>
        <form className={styles.form()} onSubmit={onSubmit} aria-busy={pending}>
          <TextField controlClassName={styles.code()} label="6자리 인증 코드" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" minLength={6} maxLength={6} required />
          {feedback}
          <Button type="submit" variant="primary" disabled={pending}>{pending ? "확인 중…" : "확인하고 켜기"}</Button>
        </form>
      </li>
    </ol>
  );
}

function QrCode({ className, matrix }: { readonly className: string; readonly matrix: readonly (readonly boolean[])[] }) {
  const size = matrix.length;
  return (
    <svg className={className} viewBox={`0 0 ${size + 8} ${size + 8}`} role="img" aria-label="인증 앱 등록 QR 코드" shapeRendering="crispEdges">
      <rect width={size + 8} height={size + 8} fill="white" />
      {matrix.flatMap((row, rowIndex) => row.map((dark, columnIndex) => dark ? <rect key={`${rowIndex}-${columnIndex}`} x={columnIndex + 4} y={rowIndex + 4} width="1" height="1" fill="black" /> : null))}
    </svg>
  );
}
