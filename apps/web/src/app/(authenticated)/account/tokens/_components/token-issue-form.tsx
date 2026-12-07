"use client";

import type { AccessTokenScope } from "@nuriteo/api-client";
import type { FormEvent, ReactNode } from "react";

import { tokenConsoleStyles } from "@/app/(authenticated)/account/tokens/_components/token-console.styles.ts";
import { useTokenIssueForm } from "@/app/(authenticated)/account/tokens/_hooks/use-token-issue-form.ts";
import { accessTokenScopes, type AccessTokenScopePreset } from "@/app/(authenticated)/account/tokens/_schema/access-token.ts";
import { Button } from "@/components/ui/button.tsx";
import { CheckboxField } from "@/components/ui/checkbox.tsx";
import { CollapsibleContent, CollapsibleIndicator, CollapsiblePanel, CollapsibleRoot, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import { DatePickerField } from "@/components/ui/date-picker-field.tsx";
import { SelectField, TextField } from "@/components/ui/field.tsx";
import { PageForm } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";

export const ACCESS_TOKEN_SCOPE_LABELS: Readonly<Record<AccessTokenScope, string>> = {
  "project:read": "프로젝트와 파일 보기",
  "project:write": "프로젝트 파일 수정",
  "project:publish": "공개 예제 게시",
  "project:manage": "프로젝트 설정과 권한 관리",
  "git:read": "Git 상태와 기록 보기",
  "git:write": "Git에 변경 사항 올리기"
};

export const ACCESS_TOKEN_PRESET_LABELS = {
  read: "읽기 전용",
  development: "개발",
  deployment: "개발과 게시",
  administration: "모든"
} as const satisfies Record<Exclude<AccessTokenScopePreset, "custom">, string>;

const presetOptions = [
  { value: "read", label: ACCESS_TOKEN_PRESET_LABELS.read },
  { value: "development", label: `${ACCESS_TOKEN_PRESET_LABELS.development} (권장)` },
  { value: "deployment", label: ACCESS_TOKEN_PRESET_LABELS.deployment },
  { value: "administration", label: `${ACCESS_TOKEN_PRESET_LABELS.administration} 권한` },
  { value: "custom", label: "직접 선택" }
] as const;

const presetDescriptions: Readonly<Record<AccessTokenScopePreset, string>> = {
  read: "프로젝트와 Git 기록을 볼 수만 있습니다.",
  development: "프로젝트 파일과 Git을 읽고 고칠 수 있습니다.",
  deployment: "개발 권한에 더해 공개 예제를 게시할 수 있습니다.",
  administration: "프로젝트 설정과 멤버 권한까지 바꿀 수 있습니다. 꼭 필요할 때만 선택하세요.",
  custom: "아래에서 필요한 권한만 고르세요."
};

export function TokenIssueForm({ feedback, pending, onCancel, onSubmit }: Readonly<{
  feedback: ReactNode;
  pending: boolean;
  onCancel: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}>) {
  const styles = tokenConsoleStyles();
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
      <Panel title="새 토큰 만들기" description="토큰 값은 만든 직후 한 번만 볼 수 있습니다.">
        <form className={styles.form()} onSubmit={onSubmit} aria-busy={pending}>
          <TextField autoFocus label="토큰 이름" description="어디에 쓰는지 알아볼 수 있게 적으세요." name="name" placeholder="예: 배포 자동화" required maxLength={120} disabled={pending} />
          <SelectField
            label="권한"
            value={scopePreset}
            options={presetOptions}
            description={presetDescriptions[scopePreset]}
            disabled={pending}
            onValueChange={selectScopePreset}
          />
          <DatePickerField
            label="만료일"
            name="expiresOn"
            min={expiryWindow.min}
            max={expiryWindow.max}
            value={expiresOn}
            disabled={pending}
            description={expiryDescription}
            required
            onValueChange={setExpiresOn}
          />
          {scopes.map((scope) => <input key={scope} type="hidden" name="scope" value={scope} />)}
          <CollapsibleRoot className={styles.advanced()} open={advancedOpen} onOpenChange={setAdvancedOpen}>
            <CollapsibleTrigger className={styles.advancedTrigger()}>
              <span>세부 권한</span>
              <span className={styles.advancedSummary()}>{scopes.length}개 선택 <CollapsibleIndicator>⌄</CollapsibleIndicator></span>
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <CollapsibleContent className={styles.advancedContent()}>
                <fieldset className={styles.scopes()}>
                  <legend className="sr-only">세부 권한 직접 선택</legend>
                  {accessTokenScopes.map((scope) => <CheckboxField checked={scopes.includes(scope)} key={scope} label={ACCESS_TOKEN_SCOPE_LABELS[scope]} description={<code>{scope}</code>} disabled={pending} onCheckedChange={(checked) => toggleScope(scope, checked)} />)}
                </fieldset>
              </CollapsibleContent>
            </CollapsiblePanel>
          </CollapsibleRoot>
          {feedback}
          <div className={styles.actions()}>
            <Button type="submit" variant="primary" disabled={pending}>{pending ? "만드는 중…" : "토큰 만들기"}</Button>
            <Button type="button" variant="ghost" disabled={pending} onClick={onCancel}>취소</Button>
          </div>
        </form>
      </Panel>
    </PageForm>
  );
}
