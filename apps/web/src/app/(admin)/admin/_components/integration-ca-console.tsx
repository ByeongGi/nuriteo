"use client";

import type { IntegrationCaBundle, IntegrationCaCollection, IntegrationCaType } from "@nuriteo/api-client";

import { AdminResultNotice } from "@/app/(admin)/admin/_components/admin-notice.tsx";
import { useIntegrationCaConsole } from "@/app/(admin)/admin/_hooks/use-integration-ca-console.ts";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  CollapsibleContent,
  CollapsibleIndicator,
  CollapsiblePanel,
  CollapsibleRoot,
  CollapsibleTrigger
} from "@/components/ui/collapsible.tsx";
import { TextareaField } from "@/components/ui/field.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { formatMessage } from "#src/i18n/format.ts";

type CaConsole = ReturnType<typeof useIntegrationCaConsole>;

/** Most integrations use a public certificate, so this stays closed and loads only when opened. */
export function IntegrationCaDisclosure({
  integrationId,
  type
}: {
  readonly integrationId: string;
  readonly type: IntegrationCaType;
}) {
  const copy = useMessages().admin.integrations.ca;
  const certificates = useIntegrationCaConsole(undefined, type, integrationId);
  return (
    <section aria-label={copy.private}>
      <CollapsibleRoot
        onOpenChange={(open) => {
          if (open && certificates.items === undefined) void certificates.load();
        }}
      >
        <CollapsibleTrigger>
          {copy.optional}
          <CollapsibleIndicator />
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <CollapsibleContent className="grid gap-5 py-4">
            <p className="m-0">{copy.whenNeeded}</p>
            <CertificateManager {...certificates} />
          </CollapsibleContent>
        </CollapsiblePanel>
      </CollapsibleRoot>
    </section>
  );
}

export function SmtpCertificates({ initialCollection }: { readonly initialCollection: IntegrationCaCollection }) {
  return <CertificateManager {...useIntegrationCaConsole(initialCollection, "smtp", "default")} emphasizeNextStep />;
}

function CertificateManager({
  activate,
  emphasizeNextStep = false,
  items,
  load,
  message,
  pending,
  stage
}: CaConsole & { readonly emphasizeNextStep?: boolean }) {
  const copy = useMessages().admin.integrations.ca;
  if (items === undefined) {
    return (
      <div className="grid justify-items-start gap-3" aria-busy={pending}>
        <AdminResultNotice result={message} />
        {pending ? (
          <p className="m-0" role="status">
            {copy.loading}
          </p>
        ) : (
          <Button onClick={() => void load()}>{copy.reload}</Button>
        )}
      </div>
    );
  }
  const hasCandidate = items.some((item) => item.state === "candidate");
  return (
    <>
      {items.length === 0 ? null : (
        <ul aria-label={copy.registered} className="m-0 grid list-none divide-y divide-border p-0">
          {items.map((item) => (
            <CertificateRow
              item={item}
              key={item.id}
              pending={pending}
              emphasized={emphasizeNextStep}
              onActivate={() => void activate(item)}
            />
          ))}
        </ul>
      )}
      <form className="grid gap-4" onSubmit={(event) => void stage(event)} aria-busy={pending}>
        <TextareaField
          label={items.length === 0 ? copy.pem : copy.newPem}
          description={copy.pemDescription}
          name="pem"
          required
          maxLength={1_048_576}
          rows={5}
          spellCheck={false}
          disabled={pending}
        />
        <p className="m-0 text-sm text-muted-foreground">{copy.notYet}</p>
        <Button
          className="justify-self-start max-[40rem]:w-full"
          type="submit"
          variant={emphasizeNextStep && !hasCandidate ? "primary" : "secondary"}
          disabled={pending}
        >
          {copy.save}
        </Button>
      </form>
      <AdminResultNotice result={message} />
    </>
  );
}

function CertificateRow({
  emphasized,
  item,
  onActivate,
  pending
}: {
  readonly emphasized: boolean;
  readonly item: IntegrationCaBundle;
  readonly onActivate: () => void;
  readonly pending: boolean;
}) {
  const t = useMessages();
  const copy = t.admin.integrations.ca;
  const active = item.state === "active";
  const activateVariant = emphasized ? "primary" : "secondary";
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0">
      <div className="grid min-w-0 flex-1 basis-64 gap-1">
        <span className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
          {formatMessage(copy.validUntil, {
            date: new Date(item.earliestExpiry).toLocaleDateString(t.admin.format.numberLocale)
          })}
          <Badge size="sm" tone={active ? "success" : "warning"} variant="status">
            {active ? copy.applied : copy.needsCheck}
          </Badge>
        </span>
        <span className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
          SHA-256 {item.fingerprints.join(", ")}
        </span>
      </div>
      {active ? null : (
        <Button variant={activateVariant} disabled={pending} onClick={onActivate}>
          {copy.activate}
        </Button>
      )}
    </li>
  );
}
