import { mutationOptions } from "../browser-mutation.ts";
import type { BrowserMutationOptions } from "../browser-mutation.ts";
import { validatedResult } from "../domain.ts";
import type { ApiResult, DomainRequestOptions } from "../domain.ts";
import type { ApiClient } from "../types.ts";
import {
  readBoolean,
  readBoundedArray,
  readBoundedString,
  readEnum,
  readExactRecord,
  readUtcTimestamp,
  readUuidV7
} from "../validation.ts";

const FILE_STATUSES = ["added", "modified", "deleted"] as const;
const SIDE_KINDS = ["absent", "text", "binary", "too_large"] as const;
const BASE_KINDS = ["git", "version", "none"] as const;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const REMOTE_ETAG = /^"git-remote-((?:[0-9a-f]{40}|[0-9a-f]{64}))"$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const MAX_FILES = 2_500;
const MAX_PATH_BYTES = 512;
const MAX_REVERT_PATHS = 100;
/** The server sends at most 256 KiB of text per side. */
const MAX_TEXT_BYTES = 256 * 1024;
const encoder = new TextEncoder();

export type ProjectFileChangeStatus = (typeof FILE_STATUSES)[number];
export type ProjectFileSideKind = (typeof SIDE_KINDS)[number];

export interface ProjectFileChange {
  readonly path: string;
  readonly status: ProjectFileChangeStatus;
  readonly baseBytes: number | null;
  readonly currentBytes: number | null;
  readonly binary: boolean;
}

export type ProjectChangeBase =
  | { readonly kind: "git"; readonly branch: string; readonly commitSha: string }
  | { readonly kind: "version"; readonly versionId: string; readonly versionName: string; readonly createdAt: string }
  | { readonly kind: "none" };

export interface ProjectChanges {
  readonly base: ProjectChangeBase;
  readonly files: readonly ProjectFileChange[];
}

export interface ProjectFileSide {
  readonly kind: ProjectFileSideKind;
  readonly text: string | null;
}

export interface ProjectFileDiff {
  readonly path: string;
  readonly status: ProjectFileChangeStatus;
  readonly base: ProjectFileSide;
  readonly current: ProjectFileSide;
}

/** A saved tree: the server Working Head, an explicit version or a recovery checkpoint. */
export type ProjectTreeReference =
  | { readonly kind: "current" }
  | { readonly kind: "version" | "recovery"; readonly id: string };

export async function listProjectChanges(
  client: ApiClient,
  projectId: string,
  options: DomainRequestOptions = {}
): Promise<ApiResult<ProjectChanges>> {
  return validatedResult(
    await client.get<unknown>(`/projects/${projectPath(projectId)}/changes`, options),
    parseChanges
  );
}

export async function getProjectChangeFile(
  client: ApiClient,
  input: { readonly projectId: string; readonly path: string },
  options: DomainRequestOptions = {}
): Promise<ApiResult<ProjectFileDiff>> {
  const query = new URLSearchParams({ path: validatePath(input.path) });
  return validatedResult(
    await client.get<unknown>(`/projects/${projectPath(input.projectId)}/changes/file?${query.toString()}`, options),
    parseFileDiff
  );
}

export async function revertProjectChanges(
  client: ApiClient,
  input: { readonly projectId: string; readonly etag: string; readonly paths: readonly string[] },
  options: BrowserMutationOptions
): Promise<ApiResult<{ readonly projectVersion: number }>> {
  if (input.paths.length === 0 || input.paths.length > MAX_REVERT_PATHS) throw new TypeError("invalid revert paths");
  if (!REMOTE_ETAG.test(input.etag)) throw new TypeError("invalid Git remote ETag");
  const response = await client.post<unknown, { paths: string[] }>(
    `/projects/${projectPath(input.projectId)}/changes/revert`,
    { paths: input.paths.map(validatePath) },
    mutationOptions(options, { "if-match": input.etag })
  );
  return validatedResult(response, (value) => {
    const record = readExactRecord(value, ["projectVersion"]);
    const projectVersion = record.projectVersion;
    if (!Number.isSafeInteger(projectVersion) || (projectVersion as number) < 1)
      throw new TypeError("invalid project version");
    return { projectVersion: projectVersion as number };
  });
}

export async function compareProjectTrees(
  client: ApiClient,
  input: { readonly projectId: string; readonly from: ProjectTreeReference; readonly to: ProjectTreeReference },
  options: DomainRequestOptions = {}
): Promise<ApiResult<readonly ProjectFileChange[]>> {
  const query = new URLSearchParams({ from: referenceParameter(input.from), to: referenceParameter(input.to) });
  return validatedResult(
    await client.get<unknown>(`/projects/${projectPath(input.projectId)}/history/compare?${query.toString()}`, options),
    (value) => readBoundedArray(readExactRecord(value, ["files"]), "files", MAX_FILES).map(parseFileChange)
  );
}

export async function getProjectComparisonFile(
  client: ApiClient,
  input: {
    readonly projectId: string;
    readonly from: ProjectTreeReference;
    readonly to: ProjectTreeReference;
    readonly path: string;
  },
  options: DomainRequestOptions = {}
): Promise<ApiResult<ProjectFileDiff>> {
  const query = new URLSearchParams({
    from: referenceParameter(input.from),
    to: referenceParameter(input.to),
    path: validatePath(input.path)
  });
  return validatedResult(
    await client.get<unknown>(
      `/projects/${projectPath(input.projectId)}/history/compare/file?${query.toString()}`,
      options
    ),
    parseFileDiff
  );
}

export function referenceParameter(reference: ProjectTreeReference): string {
  if (reference.kind === "current") return "current";
  if (!UUID.test(reference.id)) throw new TypeError("invalid history reference");
  return `${reference.kind}:${reference.id}`;
}

function parseChanges(value: unknown): ProjectChanges {
  const record = readExactRecord(value, ["base", "files"]);
  return {
    base: parseBase(record.base),
    files: readBoundedArray(record, "files", MAX_FILES).map(parseFileChange)
  };
}

function parseBase(value: unknown): ProjectChangeBase {
  const record = readExactRecord(value, ["branch", "commitSha", "createdAt", "kind", "versionId", "versionName"]);
  const kind = readEnum(record, "kind", BASE_KINDS);
  if (kind === "git") {
    const commitSha = readBoundedString(record, "commitSha", 64);
    if (!SHA.test(commitSha)) throw new TypeError("invalid Git SHA");
    return { kind, branch: readBoundedString(record, "branch", 255), commitSha };
  }
  if (kind === "version") {
    return {
      kind,
      versionId: readUuidV7(record, "versionId"),
      versionName: readBoundedString(record, "versionName", 800, { allowEmpty: true }),
      createdAt: readUtcTimestamp(record, "createdAt")
    };
  }
  return { kind };
}

function parseFileChange(value: unknown): ProjectFileChange {
  const record = readExactRecord(value, ["baseBytes", "binary", "currentBytes", "path", "status"]);
  return {
    path: readBoundedString(record, "path", MAX_PATH_BYTES),
    status: readEnum(record, "status", FILE_STATUSES),
    baseBytes: readNullableSize(record, "baseBytes"),
    currentBytes: readNullableSize(record, "currentBytes"),
    binary: readBoolean(record, "binary")
  };
}

function parseFileDiff(value: unknown): ProjectFileDiff {
  const record = readExactRecord(value, ["base", "current", "path", "status"]);
  return {
    path: readBoundedString(record, "path", MAX_PATH_BYTES),
    status: readEnum(record, "status", FILE_STATUSES),
    base: parseSide(record.base),
    current: parseSide(record.current)
  };
}

function parseSide(value: unknown): ProjectFileSide {
  const record = readExactRecord(value, ["kind", "text"]);
  const kind = readEnum(record, "kind", SIDE_KINDS);
  const text = record.text;
  if (kind === "text") {
    // File text may contain newlines and tabs, so the generic string reader
    // (which rejects control characters) does not apply.
    if (typeof text !== "string" || encoder.encode(text).byteLength > MAX_TEXT_BYTES)
      throw new TypeError("invalid file text");
    return { kind, text };
  }
  if (text !== null) throw new TypeError("unexpected file text");
  return { kind, text: null };
}

function readNullableSize(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  if (value === null) return null;
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new TypeError("invalid size");
  return value as number;
}

function validatePath(value: string): string {
  if (
    value.length === 0 ||
    encoder.encode(value).byteLength > MAX_PATH_BYTES ||
    value.startsWith("/") ||
    value.includes("\\") ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    value.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new TypeError("invalid project path");
  }
  return value;
}

function projectPath(projectId: string): string {
  return readUuidV7({ value: projectId }, "value");
}
