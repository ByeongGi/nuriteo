import type { AiFileEdit, AiPatchBlock } from "@nuriteo/api-client";

const MAX_PATH_BYTES = 1_024;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;

export type AiEditOperation = AiFileEdit["op"];

/** A proposed edit checked against the current local draft. */
export type AiEditPreview =
  | {
    readonly ok: true;
    readonly op: AiEditOperation;
    readonly path: string;
    readonly before: string;
    /** `undefined` when the file is deleted. */
    readonly after: string | undefined;
    readonly description?: string;
  }
  | {
    readonly ok: false;
    readonly op: AiEditOperation;
    readonly path: string;
    readonly error: string;
    readonly description?: string;
  };

/** The minimal write the Studio performs for one accepted edit. */
export type AiEditWrite =
  | { readonly kind: "create"; readonly path: string; readonly content: string }
  | { readonly kind: "write"; readonly path: string; readonly content: string }
  | { readonly kind: "delete"; readonly path: string };

/**
 * Returns a normalized workspace-relative POSIX path, or `undefined` when the
 * model proposed a path that could escape the Project or is not portable.
 */
export function normalizeAiEditPath(value: string): string | undefined {
  if (
    value.length === 0 ||
    new TextEncoder().encode(value).byteLength > MAX_PATH_BYTES ||
    CONTROL_CHARACTERS.test(value) ||
    value.includes("\\") ||
    value.startsWith("/") ||
    /^[A-Za-z]:/u.test(value)
  ) {
    return undefined;
  }
  const segments = value.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0 || segments.some((segment) => segment === "..")) return undefined;
  return segments.join("/");
}

/**
 * Resolves an edit against the current content. `read` returns `undefined`
 * when the path does not exist as a text file.
 */
export function previewAiEdit(edit: AiFileEdit, read: (path: string) => string | undefined): AiEditPreview {
  const description = edit.description === undefined ? {} : { description: edit.description };
  const path = normalizeAiEditPath(edit.path);
  if (path === undefined) {
    return { ok: false, op: edit.op, path: edit.path, error: "프로젝트 밖이나 올바르지 않은 경로입니다.", ...description };
  }
  const failure = (error: string): AiEditPreview => ({ ok: false, op: edit.op, path, error, ...description });
  const current = read(path);
  switch (edit.op) {
    case "create":
      if (current !== undefined) return failure("이미 있는 파일입니다.");
      return { ok: true, op: "create", path, before: "", after: edit.content, ...description };
    case "replace":
      if (current === undefined) return failure("바꿀 파일이 없습니다.");
      return { ok: true, op: "replace", path, before: current, after: edit.content, ...description };
    case "delete":
      if (current === undefined) return failure("삭제할 파일이 없습니다.");
      return { ok: true, op: "delete", path, before: current, after: undefined, ...description };
    case "patch": {
      if (current === undefined) return failure("고칠 파일이 없습니다.");
      const patched = applyAiPatchBlocks(current, edit.blocks);
      if (!patched.ok) return failure(patched.error);
      return { ok: true, op: "patch", path, before: current, after: patched.content, ...description };
    }
  }
}

/** Applies search/replace blocks in order; each search must match exactly once. */
export function applyAiPatchBlocks(
  content: string,
  blocks: readonly AiPatchBlock[]
): { readonly ok: true; readonly content: string } | { readonly ok: false; readonly error: string } {
  let next = content;
  for (const [index, block] of blocks.entries()) {
    const label = blocks.length === 1 ? "" : ` (${index + 1}번째 블록)`;
    const first = next.indexOf(block.search);
    if (block.search.length === 0 || first < 0) {
      return { ok: false, error: `바꿀 코드를 파일에서 찾지 못했습니다${label}. 파일이 그사이 바뀌었을 수 있습니다.` };
    }
    if (next.indexOf(block.search, first + 1) >= 0) {
      return { ok: false, error: `바꿀 코드가 파일의 여러 곳에 있어 위치를 정할 수 없습니다${label}.` };
    }
    next = next.slice(0, first) + block.replace + next.slice(first + block.search.length);
  }
  return { ok: true, content: next };
}

export function aiEditWrite(preview: Extract<AiEditPreview, { ok: true }>): AiEditWrite {
  if (preview.after === undefined) return { kind: "delete", path: preview.path };
  if (preview.op === "create") return { kind: "create", path: preview.path, content: preview.after };
  return { kind: "write", path: preview.path, content: preview.after };
}

export function aiEditOperationLabel(op: AiEditOperation): string {
  switch (op) {
    case "create": return "새 파일";
    case "delete": return "삭제";
    case "patch": return "부분 수정";
    case "replace": return "전체 교체";
  }
}
