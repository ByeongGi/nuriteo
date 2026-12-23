"use client";

import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { WorkspacePagesMessages } from "#src/i18n/messages/areas/workspace-pages.ts";
import { environmentNameProblem } from "@nuriteo/api-client";
import { useMemo, useState } from "react";

import { ApiError } from "@/services/http/api.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { describeDotenvProblem, parseDotenv } from "@/projects/_utils/project-environment.ts";
import {
  deleteEnvironmentVariable,
  importEnvironmentVariables,
  writeEnvironmentVariable
} from "@/services/projects/api.ts";

import type {
  EnvironmentVariable,
  EnvironmentVariableKind,
  ProjectEnvironment,
  ProjectOwner
} from "@nuriteo/api-client";
import type { FormEvent } from "react";

export interface ProjectEnvironmentTarget {
  readonly owner: ProjectOwner;
  readonly projectId: string;
}

type Feedback = { readonly error: boolean; readonly text: string };

const FIELD_CODES = ["DUPLICATE", "INVALID", "LIMIT_EXCEEDED", "REQUIRED", "RESERVED", "TOO_LARGE"] as const;

function isFieldCode(code: string): code is (typeof FIELD_CODES)[number] {
  return (FIELD_CODES as readonly string[]).includes(code);
}

/** Text for a failed environment request; field problems name the field the server named. */
export function environmentErrorMessage(error: unknown, w: Pick<WorkspacePagesMessages, "project">): string {
  const messages = w.project.environment.errors;
  if (error instanceof ApiError) {
    const field = error.fieldErrors[0];
    if (error.status === 422 && field !== undefined) {
      if (field.path.endsWith("value") && field.code === "INVALID") return messages.nulValue;
      return isFieldCode(field.code) ? messages[field.code] : messages.invalid;
    }
    if (error.status === 403) return messages.forbidden;
    if (error.status === 404) return messages.notFound;
    if (error.status === 409) return messages.archived;
    if (error.status === 413) return messages.tooLarge;
  }
  return messages.generic;
}

export function useProjectEnvironment(target: ProjectEnvironmentTarget, initial: ProjectEnvironment) {
  const mutation = useExclusiveMutation();
  const w = useMessages().workspacePages;
  const messages = useMessages();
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
      setFeedback({
        error: true,
        text: w.project.environment.errors[nameProblem === "reserved" ? "RESERVED" : "INVALID"]
      });
      return;
    }
    if (kind === "secret" && value === "") {
      setFeedback({ error: true, text: w.project.environment.errors.REQUIRED });
      return;
    }
    const replacing = editing !== undefined || environment.items.some((item) => item.name === name);
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        const result = await writeEnvironmentVariable(
          createBrowserApiClient(),
          { ...target, name, kind, value },
          { csrfToken: readCsrfCredential() }
        );
        setEnvironment(result.data);
        form.reset();
        startEditing(undefined);
        setFeedback({
          error: false,
          text: formatMessage(replacing ? w.project.environment.replaced : w.project.environment.added, { name })
        });
      } catch (error) {
        setFeedback({ error: true, text: environmentErrorMessage(error, w) });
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
        await deleteEnvironmentVariable(
          createBrowserApiClient(),
          { ...target, name: variable.name },
          { csrfToken: readCsrfCredential() }
        );
        setEnvironment((current) => ({
          ...current,
          items: current.items.filter((item) => item.name !== variable.name)
        }));
        if (editing?.name === variable.name) startEditing(undefined);
        setFeedback({ error: false, text: formatMessage(w.project.environment.deleted, { name: variable.name }) });
      } catch (error) {
        setFeedback({ error: true, text: environmentErrorMessage(error, w) });
      }
    });
  }

  async function importDotenv(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (parsed.entries.length === 0 || parsed.problems.length > 0) return;
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        const result = await importEnvironmentVariables(
          createBrowserApiClient(),
          {
            ...target,
            kind: importAsSecret ? "secret" : "plain",
            overwrite,
            items: parsed.entries
          },
          { csrfToken: readCsrfCredential() }
        );
        setEnvironment(result.data);
        setDotenv("");
        setFeedback({
          error: false,
          text: `${formatMessage(w.project.environment.imported, { count: parsed.entries.length })}${overwrite ? "" : w.project.environment.importKeptExisting}`
        });
      } catch (error) {
        setFeedback({ error: true, text: environmentErrorMessage(error, w) });
      }
    });
  }

  return {
    dotenv,
    dotenvProblems: parsed.problems.map((problem) => describeDotenvProblem(problem, messages)),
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
