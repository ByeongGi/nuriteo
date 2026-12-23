"use client";

import type { AiSettings } from "@nuriteo/api-client";

import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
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

export function AiSettingsConsole({ initialSettings }: { readonly initialSettings: AiSettings }) {
  const t = useMessages();
  const copy = useMessages().ai.admin;
  const providerOptions = [
    { label: "Anthropic", value: "anthropic" },
    { label: copy.providerOpenAi, value: "openai_compatible" }
  ] as const;
  const numberFormat = new Intl.NumberFormat(copy.numberLocale);
  const screen = useAiSettings(initialSettings);
  const { busy, form, settings, update } = screen;
  const missingKey = settings.enabled && settings.provider === "anthropic" && !settings.hasApiKey;
  return (
    <Page>
      <PageHeader title={copy.title} description={copy.description} />
      <PageForm>
        {missingKey ? <AdminNotice tone="warning">{copy.missingKey}</AdminNotice> : null}

        <Panel title={copy.usagePanel}>
          <form className="grid gap-5" onSubmit={screen.saveSettings} aria-busy={busy}>
            <SwitchField
              label={copy.enabled}
              description={copy.enabledDescription}
              checked={form.enabled}
              disabled={busy}
              onCheckedChange={(checked) => update("enabled", checked)}
            />
            <SelectField
              label={copy.provider}
              options={providerOptions}
              value={form.provider}
              disabled={busy}
              onValueChange={(value) =>
                update("provider", value === "openai_compatible" ? "openai_compatible" : "anthropic")
              }
            />
            <TextField
              label="Base URL"
              description={form.provider === "anthropic" ? copy.baseUrlAnthropic : copy.baseUrlOpenAi}
              type="url"
              inputMode="url"
              spellCheck={false}
              maxLength={2048}
              placeholder={form.provider === "anthropic" ? "https://api.anthropic.com" : "https://llm.example.com/v1"}
              value={form.baseUrl}
              disabled={busy}
              onChange={(event) => update("baseUrl", event.currentTarget.value)}
            />
            <TextField
              label={copy.model}
              description={copy.modelDescription}
              spellCheck={false}
              maxLength={200}
              value={form.model}
              disabled={busy}
              onChange={(event) => update("model", event.currentTarget.value)}
            />
            <TextField
              label={copy.maxOutputTokens}
              description={copy.maxOutputTokensDescription}
              type="number"
              inputMode="numeric"
              min={256}
              max={64000}
              value={String(form.maxOutputTokens)}
              disabled={busy}
              onChange={(event) => update("maxOutputTokens", event.currentTarget.value)}
            />
            <TextField
              label={copy.requestsPerHour}
              description={copy.requestsPerHourDescription}
              type="number"
              inputMode="numeric"
              min={1}
              max={10000}
              value={String(form.requestsPerHour)}
              disabled={busy}
              onChange={(event) => update("requestsPerHour", event.currentTarget.value)}
            />
            <TextField
              label={copy.tokensPerDay}
              description={copy.tokensPerDayDescription}
              type="number"
              inputMode="numeric"
              min={1000}
              max={100000000}
              value={String(form.tokensPerDay)}
              disabled={busy}
              onChange={(event) => update("tokensPerDay", event.currentTarget.value)}
            />
            <SwitchField
              label={copy.inlineCompletion}
              description={copy.inlineCompletionDescription}
              checked={form.inlineCompletionEnabled}
              disabled={busy}
              onCheckedChange={(checked) => update("inlineCompletionEnabled", checked)}
            />
            <AdminAreaNotice area="settings" feedback={screen.feedback} />
            <Button className="justify-self-start max-[40rem]:w-full" type="submit" variant="primary" disabled={busy}>
              {busy ? copy.saving : copy.saveSettings}
            </Button>
          </form>
        </Panel>

        <Panel title={copy.keyPanel} description={copy.keyPanelDescription}>
          <form className="grid gap-5" onSubmit={screen.saveKey} aria-busy={busy}>
            <IntegrationFacts
              items={[
                { label: copy.keyStatus, value: settings.hasApiKey ? copy.keySaved : copy.keyNone },
                {
                  label: copy.keyUpdatedAt,
                  value:
                    settings.apiKeyUpdatedAt === null
                      ? copy.keyNeverChanged
                      : formatIntegrationDate(settings.apiKeyUpdatedAt, t)
                }
              ]}
            />
            <TextField
              label={settings.hasApiKey ? copy.newApiKey : copy.apiKey}
              description={copy.apiKeyDescription}
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              maxLength={4096}
              value={form.apiKey}
              disabled={busy}
              onChange={(event) => update("apiKey", event.currentTarget.value)}
            />
            <AdminAreaNotice area="key" feedback={screen.feedback} />
            <div className="flex flex-wrap gap-2">
              <Button type="submit" variant="primary" disabled={busy || form.apiKey.trim().length === 0}>
                {settings.hasApiKey ? copy.replaceKey : copy.saveKey}
              </Button>
              {settings.hasApiKey ? (
                <Button type="button" variant="danger" disabled={busy} onClick={screen.openKeyDelete}>
                  {copy.deleteKey}
                </Button>
              ) : null}
            </div>
          </form>
        </Panel>

        <Panel title={copy.usageTitle} description={copy.usageDescription}>
          <IntegrationFacts
            items={[
              {
                label: copy.requests,
                value: formatMessage(copy.requestCount, { count: numberFormat.format(settings.usageLast24h.requests) })
              },
              { label: copy.inputTokens, value: numberFormat.format(settings.usageLast24h.inputTokens) },
              { label: copy.outputTokens, value: numberFormat.format(settings.usageLast24h.outputTokens) }
            ]}
          />
        </Panel>
      </PageForm>
      <ConfirmationDialog
        open={screen.confirmingKeyDelete}
        busy={busy}
        title={copy.deleteTitle}
        description={copy.deleteDescription}
        confirmLabel={copy.deleteKey}
        onCancel={screen.closeKeyDelete}
        onConfirm={screen.deleteKey}
      />
    </Page>
  );
}
