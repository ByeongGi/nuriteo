import { AI_LIMITS } from "@nuriteo/api-client";
import type { AiChatContext, AiChatMessage } from "@nuriteo/api-client";

/** Leaves room for the conversation inside the 512 KiB request limit. */
export const AI_CONTEXT_BUDGET_BYTES = 384 * 1024;
const MAX_FILE_BYTES = 128 * 1024;
const MAX_SELECTION_BYTES = 32 * 1024;
const MAX_HISTORY_BYTES = 96 * 1024;
const TRUNCATED_MARKER = "\n…(생략됨)";

export interface AiContextFile {
  readonly path: string;
  readonly content: string;
}

export interface AiContextSelection extends AiContextFile {
  readonly startLine: number;
  readonly endLine: number;
}

export interface AiContextInput {
  readonly openFile?: AiContextFile | undefined;
  readonly selection?: AiContextSelection | undefined;
  readonly filePaths?: readonly string[] | undefined;
  readonly attachments?: readonly AiContextFile[] | undefined;
}

export interface AiContextResult {
  readonly context: AiChatContext;
  /** Korean notices about what was left out, shown beside the input. */
  readonly notices: readonly string[];
}

/** Builds the request context within the server's size caps, explaining every omission. */
export function buildAiChatContext(input: AiContextInput): AiContextResult {
  const notices: string[] = [];
  let remaining = AI_CONTEXT_BUDGET_BYTES;
  const take = (bytes: number): boolean => {
    if (bytes > remaining) return false;
    remaining -= bytes;
    return true;
  };
  const context: {
    openFile?: AiContextFile;
    selection?: NonNullable<AiChatContext["selection"]>;
    fileTree?: string[];
    attachments?: AiContextFile[];
  } = {};

  if (input.selection !== undefined && input.selection.content.length > 0) {
    const bytes = byteLength(input.selection.content);
    if (bytes > MAX_SELECTION_BYTES || !take(bytes)) {
      notices.push("선택 영역이 너무 커서 보내지 않았습니다.");
    } else {
      context.selection = {
        path: input.selection.path,
        text: input.selection.content,
        startLine: input.selection.startLine,
        endLine: input.selection.endLine
      };
    }
  }

  if (input.openFile !== undefined) {
    const bytes = byteLength(input.openFile.content);
    if (bytes > MAX_FILE_BYTES || !take(bytes)) {
      notices.push(`${input.openFile.path}은(는) 너무 커서 보내지 않았습니다.`);
    } else {
      context.openFile = { path: input.openFile.path, content: input.openFile.content };
    }
  }

  const attachments: AiContextFile[] = [];
  for (const file of input.attachments ?? []) {
    if (file.path === context.openFile?.path) continue;
    if (attachments.length >= AI_LIMITS.maxAttachments) {
      notices.push(`첨부 파일은 ${AI_LIMITS.maxAttachments}개까지 보낼 수 있습니다.`);
      break;
    }
    const bytes = byteLength(file.content);
    if (bytes > MAX_FILE_BYTES || !take(bytes)) {
      notices.push(`${file.path}은(는) 너무 커서 첨부하지 않았습니다.`);
      continue;
    }
    attachments.push({ path: file.path, content: file.content });
  }
  if (attachments.length > 0) context.attachments = attachments;

  if (input.filePaths !== undefined && input.filePaths.length > 0) {
    const fileTree: string[] = [];
    for (const path of input.filePaths) {
      if (fileTree.length >= AI_LIMITS.maxFileTreePaths || !take(byteLength(path) + 4)) {
        notices.push(`파일 트리는 처음 ${fileTree.length}개 경로만 보냈습니다.`);
        break;
      }
      fileTree.push(path);
    }
    context.fileTree = fileTree;
  }

  return { context, notices };
}

/**
 * Keeps the most recent turns that fit the history budget. The result always
 * starts with a user turn, as the provider APIs require.
 */
export function trimAiHistory(messages: readonly AiChatMessage[]): AiChatMessage[] {
  const kept: AiChatMessage[] = [];
  let remaining = MAX_HISTORY_BYTES;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (kept.length >= AI_LIMITS.maxMessages) break;
    const message = messages[index]!;
    const content = truncateBytes(message.content, AI_LIMITS.maxMessageBytes);
    const bytes = byteLength(content);
    if (bytes > remaining && kept.length > 0) break;
    remaining -= bytes;
    kept.unshift({ role: message.role, content });
  }
  while (kept.length > 0 && kept[0]!.role !== "user") kept.shift();
  return kept;
}

export function truncateBytes(value: string, maximum: number): string {
  if (byteLength(value) <= maximum) return value;
  const encoder = new TextEncoder();
  const budget = maximum - encoder.encode(TRUNCATED_MARKER).byteLength;
  let result = "";
  let used = 0;
  for (const character of value) {
    const size = encoder.encode(character).byteLength;
    if (used + size > budget) break;
    result += character;
    used += size;
  }
  return result + TRUNCATED_MARKER;
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
