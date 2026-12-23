"use client";

import type { FormEvent, ReactNode } from "react";

import { tokenConsoleStyles } from "@/app/(authenticated)/account/tokens/_components/token-console.styles.ts";
import { useTokenIssueForm } from "@/app/(authenticated)/account/tokens/_hooks/use-token-issue-form.ts";
import {
  accessTokenScopes,
  type AccessTokenScopePreset
} from "@/app/(authenticated)/account/tokens/_schema/access-token.ts";
import { Button } from "@/components/ui/button.tsx";
import { CheckboxField } from "@/components/ui/checkbox.tsx";
import {
  CollapsibleContent,
  CollapsibleIndicator,
  CollapsiblePanel,
  CollapsibleRoot,
  CollapsibleTrigger
} from "@/components/ui/collapsible.tsx";
import { DatePickerField } from "@/components/ui/date-picker-field.tsx";
import { SelectField, TextField } from "@/components/ui/field.tsx";
import { PageForm } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { formatMessage } from "@/i18n/format.ts";
import { useMessages } from "@/i18n/i18n-provider.tsx";

const PRESET_OPTIONS = [
  "read",
  "development",
  "deployment",
  "administration",
  "custom"
] as const satisfies readonly AccessTokenScopePreset[];

export function TokenIssueForm({
  feedback,
  pending,
  onCancel,
  onSubmit
}: Readonly<{
  feedback: ReactNode;
  pending: boolean;
  onCancel: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}>) {
  const m = useMessages().accountPages.tokens;
  const styles = tokenConsoleStyles();
  const presetOptions = PRESET_OPTIONS.map((value) => ({ value, label: m.presetOptions[value] }));
  const {
    advancedOpen,
    expiresOn,
    expiryDescription,
    expiryWindow,
    scopePreset,
    scopes,
    selectScopePreset,
    setAdvancedOpen,
    setExpiresOn,
    toggleScope
  } = useTokenIssueForm();

  return (
    <PageForm>
      <Panel title={m.newToken} description={m.formDescription}>
        <form className={styles.form()} onSubmit={onSubmit} aria-busy={pending}>
          <TextField
            autoFocus
            label={m.nameLabel}
            description={m.nameDescription}
            name="name"
            placeholder={m.namePlaceholder}
            required
            maxLength={120}
            disabled={pending}
          />
          <SelectField
            label={m.scopeLabel}
            value={scopePreset}
            options={presetOptions}
            description={m.presetDescriptions[scopePreset]}
            disabled={pending}
            onValueChange={selectScopePreset}
          />
          <DatePickerField
            label={m.expiryLabel}
            name="expiresOn"
            min={expiryWindow.min}
            max={expiryWindow.max}
            value={expiresOn}
            disabled={pending}
            description={expiryDescription}
            required
            onValueChange={setExpiresOn}
          />
          {scopes.map((scope) => (
            <input key={scope} type="hidden" name="scope" value={scope} />
          ))}
          <CollapsibleRoot className={styles.advanced()} open={advancedOpen} onOpenChange={setAdvancedOpen}>
            <CollapsibleTrigger className={styles.advancedTrigger()}>
              <span>{m.advanced}</span>
              <span className={styles.advancedSummary()}>
                {formatMessage(m.selectedCount, { count: scopes.length })} <CollapsibleIndicator />
              </span>
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <CollapsibleContent className={styles.advancedContent()}>
                <fieldset className={styles.scopes()}>
                  <legend className="sr-only">{m.advancedLegend}</legend>
                  {accessTokenScopes.map((scope) => (
                    <CheckboxField
                      checked={scopes.includes(scope)}
                      key={scope}
                      label={m.scopes[scope]}
                      description={<code>{scope}</code>}
                      disabled={pending}
                      onCheckedChange={(checked) => toggleScope(scope, checked)}
                    />
                  ))}
                </fieldset>
              </CollapsibleContent>
            </CollapsiblePanel>
          </CollapsibleRoot>
          {feedback}
          <div className={styles.actions()}>
            <Button type="submit" variant="primary" disabled={pending}>
              {pending ? m.creating : m.create}
            </Button>
            <Button type="button" variant="ghost" disabled={pending} onClick={onCancel}>
              {m.cancel}
            </Button>
          </div>
        </form>
      </Panel>
    </PageForm>
  );
}
