"use client";

import type { AiSettings } from "@nuriteo/api-client";

import { formatIntegrationDate, IntegrationFacts } from "@/app/(admin)/admin/_components/admin-integration-detail.tsx";
import { AdminAreaNotice, AdminNotice } from "@/app/(admin)/admin/_components/admin-notice.tsx";
import { useAiSettings } from "@/app/(admin)/admin/integrations/ai/_hooks/use-ai-settings.ts";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { SelectField, TextField } from "@/components/ui/field.tsx";
import { PageHeader } from "@/components/ui/page-header.tsx";
import { Page, PageForm } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { SwitchField } from "@/components/ui/switch.tsx";

const PROVIDER_OPTIONS = [
  { label: "Anthropic", value: "anthropic" },
  { label: "OpenAI 호환", value: "openai_compatible" }
] as const;

const numberFormat = new Intl.NumberFormat("ko-KR");

export function AiSettingsConsole({ initialSettings }: { readonly initialSettings: AiSettings }) {
  const screen = useAiSettings(initialSettings);
  const { busy, form, settings, update } = screen;
  const missingKey = settings.enabled && settings.provider === "anthropic" && !settings.hasApiKey;
  return (
    <Page>
      <PageHeader title="AI 어시스턴트" description="Studio에서 코드를 설명하고 고치는 AI 어시스턴트를 설정합니다. 켜기 전에는 사용자에게 보이지 않습니다." />
      <PageForm>
        {missingKey ? <AdminNotice tone="warning">API 키가 없어 AI 어시스턴트를 쓸 수 없습니다. 아래에서 API 키를 저장하세요.</AdminNotice> : null}

        <Panel title="사용 설정">
          <form className="grid gap-5" onSubmit={screen.saveSettings} aria-busy={busy}>
            <SwitchField label="AI 어시스턴트 사용" description="켜면 프로젝트를 편집할 수 있는 사용자가 Studio에서 AI 패널을 쓸 수 있습니다. 보낸 코드와 대화는 선택한 제공자에게 전달됩니다." checked={form.enabled} disabled={busy} onCheckedChange={(checked) => update("enabled", checked)} />
            <SelectField label="제공자" options={PROVIDER_OPTIONS} value={form.provider} disabled={busy} onValueChange={(value) => update("provider", value === "openai_compatible" ? "openai_compatible" : "anthropic")} />
            <TextField
              label="Base URL"
              description={form.provider === "anthropic" ? "비워 두면 Anthropic 기본 주소를 씁니다. 프록시를 거칠 때만 입력하세요." : "OpenAI 호환 API의 주소입니다. 예: https://llm.example.com/v1"}
              type="url"
              inputMode="url"
              spellCheck={false}
              maxLength={2048}
              placeholder={form.provider === "anthropic" ? "https://api.anthropic.com" : "https://llm.example.com/v1"}
              value={form.baseUrl}
              disabled={busy}
              onChange={(event) => update("baseUrl", event.currentTarget.value)}
            />
            <TextField label="모델" description="제공자가 쓰는 모델 이름을 그대로 입력합니다." spellCheck={false} maxLength={200} value={form.model} disabled={busy} onChange={(event) => update("model", event.currentTarget.value)} />
            <TextField label="최대 출력 토큰" description="응답 하나가 만들 수 있는 최대 토큰 수입니다." type="number" inputMode="numeric" min={256} max={64000} value={String(form.maxOutputTokens)} disabled={busy} onChange={(event) => update("maxOutputTokens", event.currentTarget.value)} />
            <TextField label="사용자별 시간당 요청 수" description="한 사용자가 1시간 동안 보낼 수 있는 대화와 인라인 완성 요청 수입니다." type="number" inputMode="numeric" min={1} max={10000} value={String(form.requestsPerHour)} disabled={busy} onChange={(event) => update("requestsPerHour", event.currentTarget.value)} />
            <TextField label="사용자별 일일 토큰" description="한 사용자가 하루(UTC 기준) 동안 쓸 수 있는 입력과 출력 토큰의 합입니다." type="number" inputMode="numeric" min={1000} max={100000000} value={String(form.tokensPerDay)} disabled={busy} onChange={(event) => update("tokensPerDay", event.currentTarget.value)} />
            <SwitchField label="인라인 완성 사용" description="편집기에서 입력하는 동안 이어질 코드를 제안합니다. 요청이 많아지므로 한도를 함께 확인하세요. 사용자는 Studio에서 개별로 끌 수 있습니다." checked={form.inlineCompletionEnabled} disabled={busy} onCheckedChange={(checked) => update("inlineCompletionEnabled", checked)} />
            <AdminAreaNotice area="settings" feedback={screen.feedback} />
            <Button className="justify-self-start max-[40rem]:w-full" type="submit" variant="primary" disabled={busy}>{busy ? "저장 중…" : "설정 저장"}</Button>
          </form>
        </Panel>

        <Panel title="API 키" description="키는 암호화해 저장하며 저장한 뒤에는 다시 볼 수 없습니다. 키를 바꾸거나 지우려면 최근에 다시 로그인해야 합니다.">
          <form className="grid gap-5" onSubmit={screen.saveKey} aria-busy={busy}>
            <IntegrationFacts items={[
              { label: "상태", value: settings.hasApiKey ? "저장됨" : "없음" },
              { label: "마지막 변경", value: settings.apiKeyUpdatedAt === null ? "변경 기록 없음" : formatIntegrationDate(settings.apiKeyUpdatedAt) }
            ]} />
            <TextField label={settings.hasApiKey ? "새 API 키" : "API 키"} description="이 서비스 전용으로 발급한 키를 권장합니다." type="password" autoComplete="new-password" spellCheck={false} maxLength={4096} value={form.apiKey} disabled={busy} onChange={(event) => update("apiKey", event.currentTarget.value)} />
            <AdminAreaNotice area="key" feedback={screen.feedback} />
            <div className="flex flex-wrap gap-2">
              <Button type="submit" variant="primary" disabled={busy || form.apiKey.trim().length === 0}>{settings.hasApiKey ? "키 바꾸기" : "키 저장"}</Button>
              {settings.hasApiKey ? <Button type="button" variant="danger" disabled={busy} onClick={screen.openKeyDelete}>키 삭제</Button> : null}
            </div>
          </form>
        </Panel>

        <Panel title="최근 24시간 사용량" description="모든 사용자의 합계입니다. 설정을 저장하거나 페이지를 새로고침하면 갱신됩니다.">
          <IntegrationFacts items={[
            { label: "요청", value: `${numberFormat.format(settings.usageLast24h.requests)}회` },
            { label: "입력 토큰", value: numberFormat.format(settings.usageLast24h.inputTokens) },
            { label: "출력 토큰", value: numberFormat.format(settings.usageLast24h.outputTokens) }
          ]} />
        </Panel>
      </PageForm>
      <ConfirmationDialog
        open={screen.confirmingKeyDelete}
        busy={busy}
        title="API 키를 삭제할까요?"
        description="삭제하면 새 키를 저장할 때까지 Anthropic 제공자로는 AI 어시스턴트를 쓸 수 없습니다."
        confirmLabel="키 삭제"
        onCancel={screen.closeKeyDelete}
        onConfirm={screen.deleteKey}
      />
    </Page>
  );
}
