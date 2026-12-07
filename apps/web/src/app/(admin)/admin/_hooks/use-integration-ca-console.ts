"use client";

import { useState } from "react";

import { integrationCaPemSchema } from "@/app/(admin)/admin/_schema/integration-ca.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { activateIntegrationCa, listIntegrationCas, stageIntegrationCa } from "@/services/integration-ca/api.ts";
import { ApiError } from "@/services/http/api.ts";

import type { FormEvent } from "react";
import type { IntegrationCaBundle, IntegrationCaCollection, IntegrationCaType } from "@nuriteo/api-client";

export function useIntegrationCaConsole(initialCollection: IntegrationCaCollection | undefined, type: IntegrationCaType, integrationId: string) {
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
      setMessage(failure(error));
    } finally {
      setPending(false);
    }
  }

  async function stage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const parsed = integrationCaPemSchema.safeParse({ pem: String(new FormData(form).get("pem") ?? "") });
    if (!parsed.success) {
      setMessage({ error: true, text: parsed.error.issues[0]?.message ?? "이 인증서로 서버에 연결하지 못했습니다. PEM 형식, 유효 기간과 서버 주소를 확인하세요." });
      return;
    }
    const pem = parsed.data.pem;
    form.reset();
    setPending(true);
    setMessage(undefined);
    try {
      const result = await stageIntegrationCa(createBrowserApiClient(), type, integrationId, version, pem, {
        csrfToken: readCsrfCredential(),
        idempotencyKey: crypto.randomUUID(),
      });
      setItems((current) => [result.data, ...(current ?? []).filter((item) => item.state !== "candidate")]);
      setVersion(result.data.version);
      setMessage({ error: false, text: "인증서를 저장했습니다. 이제 연결을 확인하고 적용하세요." });
    } catch (error) {
      setMessage(failure(error));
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
        idempotencyKey: crypto.randomUUID(),
      });
      await load();
      setMessage({ error: false, text: "연결을 확인하고 인증서를 적용했습니다." });
    } catch (error) {
      setMessage(failure(error));
      setPending(false);
    }
  }

  return { activate, items, load, message, pending, stage };
}

function failure(error: unknown) {
  if (error instanceof ApiError && error.code === "REAUTHENTICATION_REQUIRED") {
    return { error: true, text: "보안을 위해 다시 로그인한 뒤 인증서 변경을 다시 시도하세요." };
  }
  if (error instanceof ApiError && error.status === 403) {
    return { error: true, text: "인증서를 변경할 관리자 권한이 없습니다." };
  }
  if (error instanceof ApiError && error.status === 428) {
    return { error: true, text: "페이지를 새로고침한 뒤 다시 시도하세요." };
  }
  if (error instanceof ApiError && error.status === 412) {
    return { error: true, text: "다른 곳에서 인증서가 변경되었습니다. 페이지를 새로고침한 뒤 다시 시도하세요." };
  }
  if (error instanceof ApiError && error.status === 422) {
    return { error: true, text: "이 인증서로 서버에 연결하지 못했습니다. PEM 형식, 유효 기간과 서버 주소를 확인하세요." };
  }
  if (error instanceof ApiError && error.status === 404) {
    return { error: true, text: "먼저 연결 정보를 저장한 뒤 인증서를 등록하세요." };
  }
  return { error: true, text: "인증서를 처리하지 못했습니다. 잠시 후 다시 시도하세요." };
}
