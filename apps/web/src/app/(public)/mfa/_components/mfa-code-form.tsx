"use client";

import { useState } from "react";
import type { FormEvent, ReactNode } from "react";

import { mfaSecurityStyles } from "@/app/(public)/mfa/_components/security.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { TextField } from "@/components/ui/field.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";

/** Asks for the app code first; the recovery code is the way in when the phone is gone. */
export function MfaCodeForm({
  feedback,
  onSubmit,
  pending,
  recoveryCodesRemaining
}: Readonly<{
  feedback: ReactNode;
  onSubmit: (event: FormEvent<HTMLFormElement>, recovery: boolean) => void;
  pending: boolean;
  recoveryCodesRemaining: number;
}>) {
  const m = useMessages().publicPages.mfa;
  const [recovery, setRecovery] = useState(false);
  const styles = mfaSecurityStyles();

  return (
    <form
      className={styles.form()}
      key={recovery ? "recovery" : "app"}
      onSubmit={(event) => onSubmit(event, recovery)}
      aria-busy={pending}
    >
      {recovery ? (
        <TextField
          controlClassName="font-mono"
          label={m.recoveryCode}
          description={formatMessage(m.recoveryCodeDescription, { count: recoveryCodesRemaining })}
          name="code"
          autoCapitalize="off"
          autoComplete="off"
          minLength={6}
          maxLength={128}
          required
        />
      ) : (
        <TextField
          controlClassName={styles.code()}
          label={m.sixDigitCode}
          description={m.sixDigitCodeDescription}
          name="code"
          inputMode="numeric"
          autoComplete="one-time-code"
          minLength={6}
          maxLength={128}
          required
        />
      )}
      {feedback}
      <Button type="submit" variant="primary" disabled={pending}>
        {codeSubmitLabel(pending, recovery, m)}
      </Button>
      <Button type="button" variant="ghost" disabled={pending} onClick={() => setRecovery((current) => !current)}>
        {recovery ? m.useAppCode : m.useRecoveryCode}
      </Button>
    </form>
  );
}

function codeSubmitLabel(pending: boolean, recovery: boolean, m: Messages["publicPages"]["mfa"]): string {
  if (pending) return m.checking;
  return recovery ? m.confirmWithRecovery : m.confirmCode;
}
