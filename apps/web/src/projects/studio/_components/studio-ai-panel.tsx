"use client";

import dynamic from "next/dynamic";
import { useId, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import { tv } from "tailwind-variants";

import { Button } from "#src/components/ui/button.tsx";
import { CheckboxField } from "#src/components/ui/checkbox.tsx";
import { Input } from "#src/components/ui/input.tsx";
import { Textarea } from "#src/components/ui/textarea.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";
import type { AiProposal, AiTranscriptEntry, StudioAi } from "@/projects/studio/_hooks/use-studio-ai.ts";
import { StudioIconButton } from "@/projects/studio/_components/studio-icon-button.tsx";
import { StudioFileIcon } from "@/projects/studio/_components/studio-icon.tsx";
import { aiEditOperationLabel } from "@/projects/studio/_utils/ai-edits.ts";
import type { StudioShellSession } from "@/projects/studio/_utils/studio-shell-session.ts";

const StudioAiDiff = dynamic(
  () => import("@/projects/studio/_components/studio-ai-diff.tsx").then((module) => module.StudioAiDiff),
  { loading: () => <DiffLoading />, ssr: false }
);

const styles = tv({
  slots: {
    root: "flex min-h-0 flex-1 flex-col",
    transcript: "flex min-h-0 flex-1 flex-col gap-3 overflow-auto px-2 pb-3",
    empty: "m-0 px-1 py-4 text-xs leading-relaxed text-muted-foreground",
    message: "grid gap-2 text-xs leading-relaxed",
    user: "justify-self-end max-w-[90%] whitespace-pre-wrap break-words rounded-md bg-selected px-2.5 py-1.5 text-foreground",
    assistant: "grid min-w-0 gap-2 text-foreground",
    paragraph: "m-0 whitespace-pre-wrap break-words",
    code: "m-0 overflow-auto rounded-sm border border-border bg-subtle p-2 font-mono text-[11px] leading-snug",
    error: "m-0 rounded-sm border border-danger/30 bg-danger-subtle px-2 py-1.5 text-foreground",
    notice: "m-0 text-muted-foreground",
    proposals: "m-0 grid list-none gap-2 p-0",
    proposal: "grid gap-1.5 rounded-md border border-border bg-surface p-2",
    proposalHead:
      "flex min-w-0 items-center gap-1.5 [&_strong]:min-w-0 [&_strong]:flex-1 [&_strong]:truncate [&_strong]:font-mono [&_strong]:font-medium",
    proposalMeta: "shrink-0 text-[11px] text-muted-foreground",
    proposalActions: "flex flex-wrap items-center gap-1",
    action: "min-h-7 px-2 text-xs",
    composer: "grid shrink-0 gap-1.5 border-t border-border px-2 py-2",
    chips: "flex flex-wrap items-center gap-1",
    chip: "min-h-6 max-w-full gap-1 rounded-full px-2 text-[11px] font-normal text-muted-foreground aria-pressed:bg-selected aria-pressed:text-accent-foreground [&_span]:truncate",
    input: "min-h-16 resize-none px-2 py-1.5 text-xs",
    footer: "flex items-center justify-between gap-2 text-[11px] text-muted-foreground",
    attach: "grid grid-cols-[minmax(0,1fr)_auto] gap-1"
  }
});

function DiffLoading() {
  const a = useMessages().ai.panel;
  return (
    <p className="m-0 text-xs text-muted-foreground" role="status">
      {a.preparingDiff}
    </p>
  );
}

function proposalStateSuffix(state: AiProposal["state"], a: Messages["ai"]["panel"]): string {
  if (state === "applied") return a.applied;
  if (state === "rejected") return a.rejected;
  return "";
}

export function StudioAiPanel({ session }: { readonly session: StudioShellSession }) {
  const a = useMessages().ai.panel;
  const { ai, css } = session;
  const css2 = styles();
  const status = ai.status;
  return (
    <>
      <div className={css.panelHeading()}>
        <h2 className={css.panelTitle()}>
          {a.title}
          {status?.model ? <span className="ml-1.5 font-normal text-muted-foreground">{status.model}</span> : null}
        </h2>
        <div className={css.fileActions()}>
          <StudioIconButton icon="trash" label={a.clear} disabled={ai.transcript.length === 0} onClick={ai.clear} />
        </div>
      </div>
      {status?.enabled === true ? (
        <div className={css2.root()}>
          <Transcript ai={ai} session={session} />
          <Composer ai={ai} session={session} />
        </div>
      ) : (
        <p className={css.fileEmpty()}>{a.unavailable}</p>
      )}
    </>
  );
}

function Transcript({ ai, session }: { readonly ai: StudioAi; readonly session: StudioShellSession }) {
  const a = useMessages().ai.panel;
  const css = styles();
  if (ai.transcript.length === 0) {
    return (
      <div className={css.transcript()}>
        <p className={css.empty()}>{a.empty}</p>
      </div>
    );
  }
  return (
    <div className={css.transcript()} aria-live="polite" aria-busy={ai.isStreaming}>
      {ai.transcript.map((entry) =>
        entry.role === "user" ? (
          <div className={css.message()} key={entry.id}>
            <p className={css.user()}>{entry.text}</p>
            {entry.notices?.map((notice) => (
              <p className={css.notice()} key={notice}>
                {notice}
              </p>
            ))}
          </div>
        ) : (
          <AssistantMessage ai={ai} entry={entry} key={entry.id} session={session} />
        )
      )}
    </div>
  );
}

function AssistantMessage({
  ai,
  entry,
  session
}: {
  readonly ai: StudioAi;
  readonly entry: AiTranscriptEntry;
  readonly session: StudioShellSession;
}) {
  const a = useMessages().ai.panel;
  const css = styles();
  const proposals = entry.proposalIds.map((id) => ai.proposals.get(id)).filter((proposal) => proposal !== undefined);
  const pendingIds = proposals.filter((proposal) => proposal.state === "pending").map((proposal) => proposal.id);
  const canWrite = session.canWriteLocalDraft;
  return (
    <div className={css.message()}>
      <div className={css.assistant()}>
        {entry.text.length === 0 && entry.streaming ? (
          <p className={css.notice()} role="status">
            {a.preparingAnswer}
          </p>
        ) : (
          <MessageText text={entry.text} />
        )}
        {proposals.length > 0 ? (
          <ul className={css.proposals()} aria-label={a.proposals}>
            {proposals.map((proposal) => (
              <ProposalItem ai={ai} canWrite={canWrite} key={proposal.id} proposal={proposal} session={session} />
            ))}
          </ul>
        ) : null}
        {pendingIds.length > 1 ? (
          <div className={css.proposalActions()}>
            <Button
              className={css.action()}
              size="sm"
              variant="primary"
              disabled={!canWrite || entry.streaming}
              onClick={() => ai.accept(pendingIds)}
            >
              {a.applyAll}
            </Button>
            <Button className={css.action()} size="sm" variant="ghost" onClick={() => ai.reject(pendingIds)}>
              {a.rejectAll}
            </Button>
          </div>
        ) : null}
        {entry.error === undefined ? null : (
          <p className={css.error()} role="alert">
            {entry.error}
          </p>
        )}
        {entry.notices?.map((notice) => (
          <p className={css.notice()} key={notice}>
            {notice}
          </p>
        ))}
      </div>
    </div>
  );
}

function ProposalItem({
  ai,
  canWrite,
  proposal,
  session
}: {
  readonly ai: StudioAi;
  readonly canWrite: boolean;
  readonly proposal: AiProposal;
  readonly session: StudioShellSession;
}) {
  const t = useMessages();
  const a = useMessages().ai.panel;
  const css = styles();
  const [showDiff, setShowDiff] = useState(true);
  const pending = proposal.state === "pending";
  const preview = pending ? ai.preview(proposal) : undefined;
  const error = proposal.error ?? (preview?.ok === false ? preview.error : undefined);
  return (
    <li className={css.proposal()}>
      <div className={css.proposalHead()}>
        <StudioFileIcon path={proposal.edit.path} />
        <strong title={proposal.edit.path}>{proposal.edit.path}</strong>
        <span className={css.proposalMeta()}>
          {aiEditOperationLabel(proposal.edit.op, t)}
          {proposalStateSuffix(proposal.state, a)}
        </span>
      </div>
      {proposal.edit.description === undefined ? null : <p className={css.notice()}>{proposal.edit.description}</p>}
      {error === undefined ? null : (
        <p className={css.error()} role="alert">
          {error}
        </p>
      )}
      {pending && preview?.ok === true && showDiff ? (
        <StudioAiDiff
          after={preview.after ?? ""}
          before={preview.before}
          path={preview.path}
          themePreference={session.editorThemePreference}
        />
      ) : null}
      {pending && (
        <div className={css.proposalActions()}>
          <Button
            className={css.action()}
            size="sm"
            variant="primary"
            disabled={!canWrite || preview?.ok !== true}
            title={canWrite ? undefined : a.applyOnlyWriter}
            onClick={() => ai.accept([proposal.id])}
          >
            {a.apply}
          </Button>
          <Button className={css.action()} size="sm" variant="ghost" onClick={() => ai.reject([proposal.id])}>
            {a.reject}
          </Button>
          {preview?.ok === true && (
            <Button
              className={css.action()}
              size="sm"
              variant="ghost"
              aria-pressed={showDiff}
              onClick={() => setShowDiff((current) => !current)}
            >
              {showDiff ? a.hideDiff : a.showDiff}
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

/** Renders model markdown as plain paragraphs and fenced code blocks; nothing is interpreted as HTML. */
function MessageText({ text }: { readonly text: string }) {
  const css = styles();
  const parts = text.split(/```[^\n]*\n?/u);
  return parts.map((part, index) => {
    if (part.length === 0) return null;
    const key = `${index}:${part.length}`;
    return index % 2 === 1 ? (
      <pre className={css.code()} key={key}>
        <code>{part.replace(/\n$/u, "")}</code>
      </pre>
    ) : (
      <p className={css.paragraph()} key={key}>
        {part.trim()}
      </p>
    );
  });
}

function lineRangeLabel(startLine: number, endLine: number, a: Messages["ai"]["panel"]): string {
  if (startLine === endLine) return formatMessage(a.line, { line: startLine });
  return formatMessage(a.lineRange, { end: endLine, start: startLine });
}

function Composer({ ai, session }: { readonly ai: StudioAi; readonly session: StudioShellSession }) {
  const a = useMessages().ai.panel;
  const css = styles();
  const [text, setText] = useState("");
  const [attachPath, setAttachPath] = useState("");
  const attachListId = useId();
  const { editorSelection, explorerFiles, selectedPath } = session;
  const selection =
    editorSelection !== undefined && editorSelection.path === selectedPath ? editorSelection : undefined;
  const textFiles = explorerFiles.filter((file) => file.kind === "text");
  const status = ai.status;

  function submit(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (ai.isStreaming || text.trim().length === 0) return;
    const message = text;
    setText("");
    void ai.send(message);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  }

  function attach(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const path = attachPath.trim();
    if (!textFiles.some((file) => file.path === path) || ai.attachments.includes(path)) return;
    ai.setAttachments([...ai.attachments, path]);
    setAttachPath("");
  }

  return (
    <div className={css.composer()}>
      <div className={css.chips()} role="group" aria-label={a.context}>
        {selectedPath === undefined ? null : (
          <Button
            className={css.chip()}
            size="sm"
            variant="ghost"
            aria-pressed={ai.contextOptions.openFile}
            title={selectedPath}
            onClick={() => ai.setContextOption("openFile", !ai.contextOptions.openFile)}
          >
            <span>{formatMessage(a.openFile, { name: selectedPath.split("/").at(-1) ?? selectedPath })}</span>
          </Button>
        )}
        {selection !== undefined && (
          <Button
            className={css.chip()}
            size="sm"
            variant="ghost"
            aria-pressed={ai.contextOptions.selection}
            onClick={() => ai.setContextOption("selection", !ai.contextOptions.selection)}
          >
            <span>
              {formatMessage(a.selection, { range: lineRangeLabel(selection.startLine, selection.endLine, a) })}
            </span>
          </Button>
        )}
        <Button
          className={css.chip()}
          size="sm"
          variant="ghost"
          aria-pressed={ai.contextOptions.fileTree}
          onClick={() => ai.setContextOption("fileTree", !ai.contextOptions.fileTree)}
        >
          <span>{a.fileTree}</span>
        </Button>
        {ai.attachments.map((path) => (
          <Button
            className={css.chip()}
            size="sm"
            variant="ghost"
            aria-pressed
            key={path}
            title={formatMessage(a.removeAttachment, { path })}
            onClick={() => ai.setAttachments(ai.attachments.filter((candidate) => candidate !== path))}
          >
            <span>{path.split("/").at(-1)}</span>
            <span aria-hidden="true">×</span>
          </Button>
        ))}
      </div>
      <form className={css.attach()} onSubmit={attach}>
        <Input
          className={session.css.sidebarInput()}
          aria-label={a.attachPathLabel}
          list={attachListId}
          placeholder={a.attachPlaceholder}
          autoComplete="off"
          spellCheck={false}
          value={attachPath}
          onChange={(event) => setAttachPath(event.currentTarget.value)}
        />
        <datalist id={attachListId}>
          {textFiles.slice(0, 500).map((file) => (
            <option key={file.path} value={file.path} />
          ))}
        </datalist>
        <Button
          className="min-h-8 px-2.5"
          size="sm"
          type="submit"
          disabled={!textFiles.some((file) => file.path === attachPath.trim())}
        >
          {a.attach}
        </Button>
      </form>
      <form className="grid gap-1.5" onSubmit={submit}>
        <Textarea
          className={css.input()}
          aria-label={a.messageLabel}
          placeholder={a.messagePlaceholder}
          value={text}
          onChange={(event) => setText(event.currentTarget.value)}
          onKeyDown={onKeyDown}
        />
        <div className={css.footer()}>
          <span>
            {status === undefined
              ? null
              : formatMessage(a.usage, {
                  requestLimit: status.requestsPerHour,
                  requests: status.usage.requestsLastHour,
                  tokenLimit: status.tokensPerDay.toLocaleString(a.numberLocale),
                  tokens: status.usage.tokensToday.toLocaleString(a.numberLocale)
                })}
          </span>
          {ai.isStreaming ? (
            <Button className="min-h-7 px-2.5 text-xs" size="sm" type="button" onClick={ai.stop}>
              {a.stop}
            </Button>
          ) : (
            <Button
              className="min-h-7 px-2.5 text-xs"
              size="sm"
              type="submit"
              variant="primary"
              disabled={text.trim().length === 0}
            >
              {a.send}
            </Button>
          )}
        </div>
      </form>
      {status?.inlineCompletionEnabled ? (
        <CheckboxField
          label={a.inlineCompletion}
          checked={ai.inlinePreference}
          onCheckedChange={(checked) => ai.setInlinePreference(checked)}
        />
      ) : null}
    </div>
  );
}
