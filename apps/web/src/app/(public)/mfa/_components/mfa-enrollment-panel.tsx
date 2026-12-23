"use client";

import type { MfaEnrollmentStart } from "@nuriteo/api-client";
import { useMemo } from "react";
import type { FormEvent, ReactNode } from "react";

import { mfaSecurityStyles } from "@/app/(public)/mfa/_components/security.styles.ts";
import { Button } from "#src/components/ui/button.tsx";
import { TextField } from "#src/components/ui/field.tsx";
import { createQrMatrix } from "#src/lib/qr-matrix.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

export interface MfaEnrollmentPanelProps {
  readonly enrollment: MfaEnrollmentStart;
  readonly feedback: ReactNode;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  readonly pending: boolean;
}

export function MfaEnrollmentPanel({ enrollment, feedback, pending, onSubmit }: MfaEnrollmentPanelProps) {
  const m = useMessages().publicPages.mfa;
  const matrix = useMemo(() => createQrMatrix(enrollment.provisioningUri), [enrollment.provisioningUri]);
  const styles = mfaSecurityStyles();
  return (
    <ol className={styles.steps()}>
      <li className={styles.step()}>
        <p className={styles.stepTitle()}>{m.scanStep}</p>
        <p className={styles.text()}>{m.scanApps}</p>
        <QrCode className={styles.qr()} matrix={matrix} />
        <div className={styles.manual()}>
          <span>{m.manualKey}</span>
          <code className={styles.secret()}>{enrollment.manualSecret}</code>
        </div>
      </li>
      <li className={styles.step()}>
        <p className={styles.stepTitle()}>{m.enterStep}</p>
        <form className={styles.form()} onSubmit={onSubmit} aria-busy={pending}>
          <TextField
            controlClassName={styles.code()}
            label={m.sixDigitCode}
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]{6}"
            minLength={6}
            maxLength={6}
            required
          />
          {feedback}
          <Button type="submit" variant="primary" disabled={pending}>
            {pending ? m.checking : m.confirmAndTurnOn}
          </Button>
        </form>
      </li>
    </ol>
  );
}

function QrCode({
  className,
  matrix
}: {
  readonly className: string;
  readonly matrix: readonly (readonly boolean[])[];
}) {
  const m = useMessages().publicPages.mfa;
  const size = matrix.length;
  return (
    <svg
      className={className}
      viewBox={`0 0 ${size + 8} ${size + 8}`}
      role="img"
      aria-label={m.qrLabel}
      shapeRendering="crispEdges"
    >
      <rect width={size + 8} height={size + 8} fill="white" />
      {matrix.flatMap((row, rowIndex) =>
        row.map((dark, columnIndex) =>
          dark ? (
            <rect
              key={`${rowIndex}-${columnIndex}`}
              x={columnIndex + 4}
              y={rowIndex + 4}
              width="1"
              height="1"
              fill="black"
            />
          ) : null
        )
      )}
    </svg>
  );
}
