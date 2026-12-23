"use client";

import type { ReactNode } from "react";

import { mfaSecurityStyles } from "@/app/(public)/mfa/_components/security.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { CheckboxField } from "@/components/ui/checkbox.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

export function MfaRecoveryCodes({
  codes,
  feedback,
  onCopy,
  onFinish,
  saved,
  setSaved
}: Readonly<{
  codes: readonly string[];
  feedback: ReactNode;
  onCopy: () => void;
  onFinish: () => void;
  saved: boolean;
  setSaved: (saved: boolean) => void;
}>) {
  const m = useMessages().publicPages.mfa;
  const styles = mfaSecurityStyles();
  return (
    <div className={styles.stack()}>
      <p className={styles.text()}>
        {m.recoveryIntro} <strong className="text-foreground">{m.recoveryIntroStrong}</strong> {m.recoveryIntroAfter}
      </p>
      <ul className={styles.recoveryList()} aria-label={m.recoveryCode}>
        {codes.map((code) => (
          <li key={code}>
            <code className={styles.recoveryCode()}>{code}</code>
          </li>
        ))}
      </ul>
      {feedback}
      <CheckboxField
        checked={saved}
        label={m.recoveryCodesSaved}
        description={saved ? undefined : m.recoveryCodesSavedHint}
        onCheckedChange={setSaved}
      />
      <div className={styles.actions()}>
        <Button variant={saved ? "secondary" : "primary"} onClick={onCopy}>
          {m.copyAllCodes}
        </Button>
        <Button variant={saved ? "primary" : "secondary"} disabled={!saved} onClick={onFinish}>
          {m.done}
        </Button>
      </div>
    </div>
  );
}
