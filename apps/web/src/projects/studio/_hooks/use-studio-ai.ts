"use client";

import type { AiChatMessage, AiErrorCode, AiFileEdit, AiStatus, ProjectOwner } from "@nuriteo/api-client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";
import type { InlineCompletionSource } from "@/projects/_components/project-monaco-editor.tsx";
import { buildAiChatContext, trimAiHistory } from "@/projects/studio/_utils/ai-context.ts";
import { aiEditWrite, previewAiEdit } from "@/projects/studio/_utils/ai-edits.ts";
import type { AiEditPreview } from "@/projects/studio/_utils/ai-edits.ts";
import type { StudioShellSession } from "@/projects/studio/_utils/studio-shell-session.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { ApiAbortError, ApiError } from "@/services/http/api.ts";
import { getAiStatus, requestAiCompletion, streamAiChat } from "@/services/ai/api.ts";

const INLINE_STORAGE_KEY = "nuriteo.studio.ai-inline-completion";
const COMPLETION_TIMEOUT_MS = 20_000;

export type AiProposalState = "applied" | "pending" | "rejected";

export interface AiProposal {
  readonly id: string;
  readonly edit: AiFileEdit;
  readonly state: AiProposalState;
  readonly error?: string;
}

export interface AiTranscriptEntry {
  readonly id: string;
  readonly role: "assistant" | "user";
  readonly text: string;
  readonly proposalIds: readonly string[];
  readonly error?: string;
  readonly notices?: readonly string[];
  readonly streaming?: boolean;
}

export interface AiContextOptions {
  readonly openFile: boolean;
  readonly selection: boolean;
  readonly fileTree: boolean;
}

export interface StudioAi {
  readonly status: AiStatus | undefined;
  readonly transcript: readonly AiTranscriptEntry[];
  readonly proposals: ReadonlyMap<string, AiProposal>;
  readonly isStreaming: boolean;
  readonly contextOptions: AiContextOptions;
  readonly attachments: readonly string[];
  readonly inlinePreference: boolean;
  /** Defined only when the instance and the user both enabled completions. */
  readonly inlineCompletion: InlineCompletionSource | undefined;
  send(text: string): Promise<void>;
  stop(): void;
  clear(): void;
  preview(proposal: AiProposal): AiEditPreview;
  accept(ids: readonly string[]): void;
  reject(ids: readonly string[]): void;
  setContextOption(key: keyof AiContextOptions, value: boolean): void;
  setAttachments(paths: readonly string[]): void;
  setInlinePreference(value: boolean): void;
}

export function useStudioAi(session: StudioShellSession): StudioAi {
  const t = useMessages();
  const errors = useMessages().ai.errors;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const { project } = session;
  const owner = useMemo<ProjectOwner>(
    () => ({ ownerType: project.ownerType, ownerId: project.ownerId }) as ProjectOwner,
    [project.ownerId, project.ownerType]
  );
  const [status, setStatus] = useState<AiStatus>();
  const [transcript, setTranscript] = useState<readonly AiTranscriptEntry[]>([]);
  const [proposals, setProposals] = useState<ReadonlyMap<string, AiProposal>>(new Map());
  const proposalsRef = useRef(proposals);
  proposalsRef.current = proposals;
  const [isStreaming, setIsStreaming] = useState(false);
  const [contextOptions, setContextOptions] = useState<AiContextOptions>({
    fileTree: true,
    openFile: true,
    selection: true
  });
  const [attachments, setAttachments] = useState<readonly string[]>([]);
  const [inlinePreference, setInlinePreferenceState] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const refreshStatus = useCallback(async () => {
    try {
      setStatus((await getAiStatus(createBrowserApiClient())).data);
    } catch {
      setStatus(undefined);
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
    setInlinePreferenceState(globalThis.localStorage?.getItem(INLINE_STORAGE_KEY) === "on");
    return () => abortRef.current?.abort();
  }, [refreshStatus]);

  function readCurrent(path: string): string | undefined {
    const current = sessionRef.current;
    const adapter = current.adapterRef.current;
    if (!adapter) return undefined;
    const file = adapter.workspace.getState().files.find((candidate) => candidate.path === path);
    if (file?.kind !== "text") return undefined;
    try {
      return current.readWorkspaceText(path);
    } catch {
      return undefined;
    }
  }

  function updateEntry(id: string, change: (entry: AiTranscriptEntry) => AiTranscriptEntry): void {
    setTranscript((entries) => entries.map((entry) => (entry.id === id ? change(entry) : entry)));
  }

  async function send(text: string): Promise<void> {
    const question = text.trim();
    if (question.length === 0 || abortRef.current !== null) return;
    const current = sessionRef.current;
    const history: AiChatMessage[] = transcript
      .filter((entry) => entry.text.length > 0 || entry.proposalIds.length > 0)
      .map((entry) => ({ role: entry.role, content: historyText(entry, proposalsRef.current) }));
    const messages = trimAiHistory([...history, { role: "user", content: question }]);
    const selection = current.editorSelection;
    const { context, notices } = buildAiChatContext(
      {
        openFile:
          contextOptions.openFile && current.selectedPath !== undefined ? fileFor(current.selectedPath) : undefined,
        selection:
          contextOptions.selection && selection !== undefined && selection.path === current.selectedPath
            ? {
                path: selection.path,
                content: selection.text,
                startLine: selection.startLine,
                endLine: selection.endLine
              }
            : undefined,
        filePaths: contextOptions.fileTree ? current.explorerFiles.map((file) => file.path) : undefined,
        attachments: attachments.flatMap((path) => fileFor(path) ?? [])
      },
      t
    );
    const userEntry: AiTranscriptEntry = {
      id: crypto.randomUUID(),
      role: "user",
      text: question,
      proposalIds: [],
      ...(notices.length > 0 ? { notices } : {})
    };
    const assistantId = crypto.randomUUID();
    setTranscript((entries) => [
      ...entries,
      userEntry,
      { id: assistantId, role: "assistant", text: "", proposalIds: [], streaming: true }
    ]);
    const controller = new AbortController();
    abortRef.current = controller;
    setIsStreaming(true);
    try {
      for await (const event of streamAiChat(
        owner,
        current.project.id,
        { messages, context },
        { csrfToken: readCsrfCredential(), signal: controller.signal }
      )) {
        if (event.type === "delta") {
          updateEntry(assistantId, (entry) => ({ ...entry, text: entry.text + event.text }));
        } else if (event.type === "edit") {
          const proposal: AiProposal = { id: crypto.randomUUID(), edit: event.edit, state: "pending" };
          setProposals((map) => new Map(map).set(proposal.id, proposal));
          updateEntry(assistantId, (entry) => ({ ...entry, proposalIds: [...entry.proposalIds, proposal.id] }));
        } else if (event.type === "error") {
          updateEntry(assistantId, (entry) => ({ ...entry, error: streamErrorMessage(event.code, errors) }));
        } else if (event.type === "done" && event.stopReason === "max_tokens") {
          updateEntry(assistantId, (entry) => ({ ...entry, notices: [errors.truncated] }));
        }
      }
    } catch (error) {
      updateEntry(assistantId, (entry) => ({ ...entry, error: requestErrorMessage(error, errors) }));
    } finally {
      updateEntry(assistantId, (entry) => ({ ...entry, streaming: false }));
      abortRef.current = null;
      setIsStreaming(false);
      void refreshStatus();
    }

    function fileFor(path: string): { path: string; content: string } | undefined {
      const content = readCurrent(path);
      return content === undefined ? undefined : { path, content };
    }
  }

  function accept(ids: readonly string[]): void {
    const current = sessionRef.current;
    if (current.runtime.localDraftAccess !== "writer") return;
    const results = new Map<string, Pick<AiProposal, "error" | "state">>();
    // One at a time, so an edit can build on a file an earlier one created.
    for (const id of ids) {
      const proposal = proposalsRef.current.get(id);
      if (proposal?.state !== "pending") continue;
      const preview = previewAiEdit(proposal.edit, readCurrent, t);
      if (!preview.ok) {
        results.set(id, { state: "pending", error: preview.error });
        continue;
      }
      const failed = current.applyAiEdits([aiEditWrite(preview)]);
      results.set(id, failed.length === 0 ? { state: "applied" } : { state: "pending", error: errors.writeFailed });
    }
    setProposals((map) => {
      const next = new Map(map);
      for (const [id, result] of results) {
        const proposal = next.get(id);
        if (proposal === undefined) continue;
        const { error: _previous, ...rest } = proposal;
        next.set(id, { ...rest, state: result.state, ...(result.error === undefined ? {} : { error: result.error }) });
      }
      return next;
    });
  }

  function reject(ids: readonly string[]): void {
    setProposals((map) => {
      const next = new Map(map);
      for (const id of ids) {
        const proposal = next.get(id);
        if (proposal?.state === "pending") next.set(id, { ...proposal, state: "rejected" });
      }
      return next;
    });
  }

  // Read-only tabs never ask: the editor cannot accept a suggestion there.
  const completionEnabled =
    status?.enabled === true && status.inlineCompletionEnabled && inlinePreference && session.canWriteLocalDraft;
  const inlineCompletion = useCallback<InlineCompletionSource>(
    async (request) => {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(COMPLETION_TIMEOUT_MS)]);
      const result = await requestAiCompletion(
        createBrowserApiClient(),
        {
          owner,
          projectId: sessionRef.current.project.id,
          path: request.path,
          language: request.language,
          prefix: request.prefix,
          suffix: request.suffix
        },
        { csrfToken: readCsrfCredential(), signal }
      );
      return result.data.completion;
    },
    [owner]
  );

  return {
    accept,
    attachments,
    clear: () => {
      abortRef.current?.abort();
      setTranscript([]);
      setProposals(new Map());
    },
    contextOptions,
    inlineCompletion: completionEnabled ? inlineCompletion : undefined,
    inlinePreference,
    isStreaming,
    preview: (proposal) => previewAiEdit(proposal.edit, readCurrent, t),
    proposals,
    reject,
    send,
    setAttachments,
    setContextOption: (key, value) => setContextOptions((options) => ({ ...options, [key]: value })),
    setInlinePreference: (value) => {
      setInlinePreferenceState(value);
      globalThis.localStorage?.setItem(INLINE_STORAGE_KEY, value ? "on" : "off");
    },
    status,
    stop: () => abortRef.current?.abort(),
    transcript
  };
}

/** Conversation history sent back to the model, not shown to the viewer, so it stays in one language. */
function historyText(entry: AiTranscriptEntry, proposals: ReadonlyMap<string, AiProposal>): string {
  if (entry.proposalIds.length === 0) return entry.text;
  const summary = entry.proposalIds
    .map((id) => proposals.get(id))
    .filter((proposal) => proposal !== undefined)
    .map((proposal) => `- ${proposal.edit.op} ${proposal.edit.path} (${proposalStateLabel(proposal.state)})`)
    .join("\n");
  return `${entry.text}\n\n[제안한 파일 편집]\n${summary}`.trim();
}

function proposalStateLabel(state: AiProposalState): string {
  switch (state) {
    case "applied":
      return "적용됨";
    case "pending":
      return "검토 중";
    case "rejected":
      return "거절됨";
  }
}

function streamErrorMessage(code: AiErrorCode, errors: Messages["ai"]["errors"]): string {
  switch (code) {
    case "AI_PROVIDER_AUTH":
      return errors.providerAuth;
    case "AI_PROVIDER_RATE_LIMITED":
      return errors.providerRateLimited;
    case "AI_PROVIDER_REJECTED":
      return errors.providerRejected;
    case "AI_PROVIDER_TIMEOUT":
      return errors.providerTimeout;
    case "AI_PROVIDER_UNAVAILABLE":
      return errors.providerUnavailable;
    case "AI_REFUSED":
      return errors.refused;
    case "AI_RESPONSE_INVALID":
      return errors.responseInvalid;
    case "AI_STREAM_INTERRUPTED":
      return errors.streamInterrupted;
  }
}

function requestErrorMessage(error: unknown, errors: Messages["ai"]["errors"]): string {
  if (error instanceof ApiAbortError) return errors.stopped;
  if (error instanceof ApiError) {
    if (error.status === 409) return errors.disabled;
    if (error.status === 429) return errors.quota;
    if (error.status === 403) return errors.forbidden;
    if (error.status === 413) return errors.tooLarge;
    if (error.status === 401) return errors.signedOut;
  }
  return errors.generic;
}
