"use client";

import { environmentNameProblem } from "@nuriteo/api-client";
import { useMemo, useState } from "react";

import { ApiError } from "@/services/http/api.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { dotenvProblemMessage, parseDotenv } from "@/projects/_utils/project-environment.ts";
import { deleteEnvironmentVariable, importEnvironmentVariables, writeEnvironmentVariable } from "@/services/projects/api.ts";

import type { EnvironmentVariable, EnvironmentVariableKind, ProjectEnvironment, ProjectOwner } from "@nuriteo/api-client";
import type { FormEvent } from "react";

export interface ProjectEnvironmentTarget {
  readonly owner: ProjectOwner;
  readonly projectId: string;
}

type Feedback = { readonly error: boolean; readonly text: string };

const FIELD_MESSAGES: Readonly<Record<string, string>> = {
  DUPLICATE: "같은 이름이 두 번 들어 있습니다.",
  INVALID: "이름은 영문, 숫자, 밑줄(_)만 쓸 수 있고 숫자로 시작할 수 없습니다.",
  LIMIT_EXCEEDED: "프로젝트에 둘 수 있는 변수 개수(100개)나 전체 크기(128KiB)를 넘습니다.",
  REQUIRED: "시크릿에는 값이 있어야 합니다.",
  RESERVED: "Studio가 직접 정하는 이름(PATH, HOME, PORT, NODE_OPTIONS 등)은 쓸 수 없습니다.",
  TOO_LARGE: "값은 32KiB까지 저장할 수 있습니다."
};

/** Korean text for a failed environment request; field problems name the field the server named. */
export function environmentErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const field = error.fieldErrors[0];
    if (error.status === 422 && field !== undefined) {
      if (field.path.endsWith("value") && field.code === "INVALID") return "값에 NUL 문자를 넣을 수 없습니다.";
      return FIELD_MESSAGES[field.code] ?? "입력값이 올바르지 않습니다.";
    }
    if (error.status === 403) return "환경 변수는 쓰기 권한이 있는 사람만 바꿀 수 있습니다.";
    if (error.status === 404) return "이미 삭제되었거나 볼 수 없는 변수입니다. 새로 고친 뒤 확인하세요.";
    if (error.status === 409) return "보관된 프로젝트의 환경 변수는 바꿀 수 없습니다.";
    if (error.status === 413) return "한 번에 보내기에는 너무 큽니다. 나눠서 가져오세요.";
  }
  return "요청을 완료하지 못했습니다. 잠시 뒤 다시 시도하세요.";
}

export function useProjectEnvironment(target: ProjectEnvironmentTarget, initial: ProjectEnvironment) {
  const mutation = useExclusiveMutation();
  const [environment, setEnvironment] = useState(initial);
  const [feedback, setFeedback] = useState<Feedback>();
  const [editing, setEditing] = useState<EnvironmentVariable>();
  const [kind, setKind] = useState<EnvironmentVariableKind>("plain");
  const [pendingDeletion, setPendingDeletion] = useState<EnvironmentVariable>();
  const [dotenv, setDotenv] = useState("");
  const [importAsSecret, setImportAsSecret] = useState(false);
  const [overwrite, setOverwrite] = useState(false);
  const parsed = useMemo(() => parseDotenv(dotenv), [dotenv]);

  function startEditing(variable: EnvironmentVariable | undefined) {
    setEditing(variable);
    setKind(variable?.kind ?? "plain");
    setFeedback(undefined);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const name = editing?.name ?? String(data.get("name") ?? "").trim();
    const value = String(data.get("value") ?? "");
    const nameProblem = environmentNameProblem(name);
    if (nameProblem !== undefined) {
      setFeedback({ error: true, text: FIELD_MESSAGES[nameProblem === "reserved" ? "RESERVED" : "INVALID"] ?? "" });
      return;
    }
    if (kind === "secret" && value === "") {
      setFeedback({ error: true, text: FIELD_MESSAGES["REQUIRED"] ?? "" });
      return;
    }
    const replacing = editing !== undefined || environment.items.some((item) => item.name === name);
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        const result = await writeEnvironmentVariable(createBrowserApiClient(), { ...target, name, kind, value }, { csrfToken: readCsrfCredential() });
        setEnvironment(result.data);
        form.reset();
        startEditing(undefined);
        setFeedback({ error: false, text: `${name}${replacing ? "의 값을 바꿨습니다." : "을(를) 추가했습니다."} Studio를 다시 열면 적용됩니다.` });
      } catch (error) {
        setFeedback({ error: true, text: environmentErrorMessage(error) });
      }
    });
  }

  async function remove() {
    const variable = pendingDeletion;
    if (variable === undefined) return;
    setPendingDeletion(undefined);
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        await deleteEnvironmentVariable(createBrowserApiClient(), { ...target, name: variable.name }, { csrfToken: readCsrfCredential() });
        setEnvironment((current) => ({ ...current, items: current.items.filter((item) => item.name !== variable.name) }));
        if (editing?.name === variable.name) startEditing(undefined);
        setFeedback({ error: false, text: `${variable.name}을(를) 삭제했습니다.` });
      } catch (error) {
        setFeedback({ error: true, text: environmentErrorMessage(error) });
      }
    });
  }

  async function importDotenv(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (parsed.entries.length === 0 || parsed.problems.length > 0) return;
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        const result = await importEnvironmentVariables(createBrowserApiClient(), {
          ...target,
          kind: importAsSecret ? "secret" : "plain",
          overwrite,
          items: parsed.entries
        }, { csrfToken: readCsrfCredential() });
        setEnvironment(result.data);
        setDotenv("");
        setFeedback({ error: false, text: `${parsed.entries.length}개 항목을 가져왔습니다.${overwrite ? "" : " 이미 있던 이름은 그대로 두었습니다."}` });
      } catch (error) {
        setFeedback({ error: true, text: environmentErrorMessage(error) });
      }
    });
  }

  return {
    dotenv,
    dotenvProblems: parsed.problems.map(dotenvProblemMessage),
    dotenvEntryCount: parsed.entries.length,
    editing,
    environment,
    feedback,
    importAsSecret,
    importDotenv,
    isPending: mutation.isPending,
    kind,
    overwrite,
    pendingDeletion,
    remove,
    save,
    setDotenv,
    setImportAsSecret,
    setKind,
    setOverwrite,
    setPendingDeletion,
    startEditing
  };
}
