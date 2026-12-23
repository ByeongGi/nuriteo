"use client";

import { useState } from "react";

import { createIntegrationCaPemSchema } from "@/app/(admin)/admin/_schema/integration-ca.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { activateIntegrationCa, listIntegrationCas, stageIntegrationCa } from "@/services/integration-ca/api.ts";
import { ApiError } from "@/services/http/api.ts";

import type { FormEvent } from "react";
import type { IntegrationCaBundle, IntegrationCaCollection, IntegrationCaType } from "@nuriteo/api-client";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";

export function useIntegrationCaConsole(
  initialCollection: IntegrationCaCollection | undefined,
  type: IntegrationCaType,
  integrationId: string
) {
  const t = useMessages();
  const caCopy = t.admin.integrations.ca.hook;
  const [items, setItems] = useState<readonly IntegrationCaBundle[] | undefined>(initialCollection?.items);
  const [version, setVersion] = useState(initialCollection?.version ?? 0);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ readonly error: boolean; readonly text: string }>();

  async function load() {
    setPending(true);
    setMessage(undefined);
    try {
      const result = await listIntegrationCas(createBrowserApiClient(), type, integrationId);
      setItems(result.data.items);
      setVersion(result.data.version);
    } catch (error) {
      setMessage(failure(error, caCopy));
    } finally {
      setPending(false);
    }
  }

  async function stage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const parsed = createIntegrationCaPemSchema(t).safeParse({ pem: String(new FormData(form).get("pem") ?? "") });
    if (!parsed.success) {
      setMessage({ error: true, text: parsed.error.issues[0]?.message ?? caCopy.connectFailed });
      return;
    }
    const pem = parsed.data.pem;
    form.reset();
    setPending(true);
    setMessage(undefined);
    try {
      const result = await stageIntegrationCa(createBrowserApiClient(), type, integrationId, version, pem, {
        csrfToken: readCsrfCredential(),
        idempotencyKey: crypto.randomUUID()
      });
      setItems((current) => [result.data, ...(current ?? []).filter((item) => item.state !== "candidate")]);
      setVersion(result.data.version);
      setMessage({ error: false, text: caCopy.staged });
    } catch (error) {
      setMessage(failure(error, caCopy));
    } finally {
      setPending(false);
    }
  }

  async function activate(candidate: IntegrationCaBundle) {
    setPending(true);
    setMessage(undefined);
    try {
      await activateIntegrationCa(createBrowserApiClient(), type, integrationId, candidate.id, candidate.version, {
        csrfToken: readCsrfCredential(),
        idempotencyKey: crypto.randomUUID()
      });
      await load();
      setMessage({ error: false, text: caCopy.activated });
    } catch (error) {
      setMessage(failure(error, caCopy));
      setPending(false);
    }
  }

  return { activate, items, load, message, pending, stage };
}

function failure(error: unknown, caCopy: Messages["admin"]["integrations"]["ca"]["hook"]) {
  if (error instanceof ApiError && error.code === "REAUTHENTICATION_REQUIRED") {
    return { error: true, text: caCopy.reauth };
  }
  if (error instanceof ApiError && error.status === 403) {
    return { error: true, text: caCopy.forbidden };
  }
  if (error instanceof ApiError && error.status === 428) {
    return { error: true, text: caCopy.refresh };
  }
  if (error instanceof ApiError && error.status === 412) {
    return { error: true, text: caCopy.conflict };
  }
  if (error instanceof ApiError && error.status === 422) {
    return { error: true, text: caCopy.connectFailed };
  }
  if (error instanceof ApiError && error.status === 404) {
    return { error: true, text: caCopy.saveFirst };
  }
  return { error: true, text: caCopy.failed };
}
