import { formatMessage } from "#src/i18n/format.ts";
import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";
import {
  ApiError,
  createSiteDeployment,
  finalizeSiteDeployment,
  isDeploymentFilePath,
  listSiteDeployments,
  siteDeploymentFilePath
} from "@nuriteo/api-client";
import type { ApiClient, DeploymentTarget, ProjectOwner, SiteDeployment, SiteLimits } from "@nuriteo/api-client";

/** Build output folders, most specific first. */
export const OUTPUT_DIRECTORY_CANDIDATES = ["dist", "out", "build"] as const;
const UPLOAD_CONCURRENCY = 4;
const PUBLISH_POLL_MS = 1_500;
const PUBLISH_POLL_LIMIT = 200;

export interface DeployableFile {
  /** Relative to the output directory. */
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface DeployProject {
  readonly owner: ProjectOwner;
  readonly projectId: string;
}

export type DeployProgress =
  | { readonly phase: "hashing" }
  | { readonly phase: "uploading"; readonly done: number; readonly total: number }
  | { readonly phase: "finalizing" }
  | { readonly phase: "publishing" };

export interface DeployRequest {
  readonly client: ApiClient;
  readonly csrfToken: string;
  readonly project: DeployProject;
  readonly target: DeploymentTarget;
  readonly spaFallback: boolean;
  readonly promote: boolean;
  readonly files: readonly DeployableFile[];
  readonly fetch?: typeof globalThis.fetch;
  readonly onProgress?: (progress: DeployProgress) => void;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Picks the first known build folder that exists among `directories`. */
export function detectOutputDirectory(directories: Iterable<string>): string | undefined {
  const present = new Set(directories);
  return OUTPUT_DIRECTORY_CANDIDATES.find((candidate) => present.has(candidate));
}

/** Files under `directory` from a whole-workspace listing, with the folder prefix removed. */
export function filesUnder(directory: string, files: readonly DeployableFile[]): DeployableFile[] {
  const prefix = directory === "." ? "" : `${directory.replace(/\/+$/u, "")}/`;
  return files
    .filter((file) => file.path.startsWith(prefix) && file.path.length > prefix.length)
    .map((file) => ({ path: file.path.slice(prefix.length), bytes: file.bytes }));
}

/** Checks the files against the instance limits before anything is sent; a message, or undefined. */
export function checkDeployableFiles(
  files: readonly DeployableFile[],
  limits: SiteLimits,
  t: Pick<Messages, "studioFeatures"> = ko
): string | undefined {
  const d = t.studioFeatures.deploy;
  if (files.length === 0) return d.checkNoFiles;
  if (!files.some((file) => file.path === "index.html")) {
    return d.checkNoIndex;
  }
  if (files.length > limits.maxFiles)
    return formatMessage(d.checkTooManyFiles, { limit: limits.maxFiles.toLocaleString(d.numberLocale) });
  const invalid = files.find((file) => !isDeploymentFilePath(file.path));
  if (invalid !== undefined) return formatMessage(d.checkInvalidName, { path: invalid.path });
  const large = files.find((file) => file.bytes.byteLength > limits.maxFileBytes);
  if (large !== undefined)
    return formatMessage(d.checkFileTooLarge, { limit: formatBytes(limits.maxFileBytes), path: large.path });
  const total = files.reduce((sum, file) => sum + file.bytes.byteLength, 0);
  if (total > limits.maxTotalBytes)
    return formatMessage(d.checkTotalTooLarge, { limit: formatBytes(limits.maxTotalBytes), total: formatBytes(total) });
  return undefined;
}

/**
 * Uploads `files` as one deployment: manifest, then each missing content,
 * then finalize. External targets are polled until their publish finishes.
 */
export async function deploySite(request: DeployRequest): Promise<SiteDeployment> {
  const fetchImplementation = request.fetch ?? globalThis.fetch.bind(globalThis);
  const sleep = request.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  request.onProgress?.({ phase: "hashing" });
  const hashed = await Promise.all(
    request.files.map(async (file) => ({ ...file, sha256: await sha256Hex(file.bytes) }))
  );
  const created = await createSiteDeployment(
    request.client,
    {
      ...request.project,
      target: request.target,
      spaFallback: request.spaFallback,
      files: hashed.map((file) => ({ path: file.path, size: file.bytes.byteLength, sha256: file.sha256 }))
    },
    { csrfToken: request.csrfToken }
  );
  const deploymentId = created.data.deployment.id;
  const byDigest = new Map(hashed.map((file) => [file.sha256, file.bytes]));
  const queue = [...created.data.uploadSha256];
  const total = queue.length;
  let done = 0;
  request.onProgress?.({ phase: "uploading", done, total });
  async function worker(): Promise<void> {
    for (let sha = queue.shift(); sha !== undefined; sha = queue.shift()) {
      const bytes = byDigest.get(sha);
      if (bytes === undefined) throw new Error("The server asked for content that was not sent.");
      const response = await fetchImplementation(
        `/api/v1${siteDeploymentFilePath({ ...request.project, deploymentId, sha256: sha })}`,
        {
          body: new Blob([bytes as Uint8Array<ArrayBuffer>]),
          credentials: "same-origin",
          headers: { "content-type": "application/octet-stream", "x-csrf-token": request.csrfToken },
          method: "PUT"
        }
      );
      if (response.status !== 204) throw new DeployUploadError(response.status);
      done += 1;
      request.onProgress?.({ phase: "uploading", done, total });
    }
  }
  await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, Math.max(total, 1)) }, () => worker()));
  request.onProgress?.({ phase: "finalizing" });
  let deployment = (
    await finalizeSiteDeployment(
      request.client,
      {
        ...request.project,
        deploymentId,
        promote: request.promote
      },
      { csrfToken: request.csrfToken }
    )
  ).data;
  if (deployment.state === "publishing") request.onProgress?.({ phase: "publishing" });
  for (let attempt = 0; deployment.state === "publishing" && attempt < PUBLISH_POLL_LIMIT; attempt += 1) {
    await sleep(PUBLISH_POLL_MS);
    const listed = await listSiteDeployments(request.client, request.project);
    deployment = listed.data.items.find((item) => item.id === deploymentId) ?? deployment;
  }
  return deployment;
}

export class DeployUploadError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`deployment file upload failed with ${status}`);
    this.name = "DeployUploadError";
    this.status = status;
  }
}

/** A message for a failed deploy step. */
export function deployErrorMessage(error: unknown, t: Pick<Messages, "studioFeatures"> = ko): string {
  const d = t.studioFeatures.deploy;
  if (error instanceof DeployUploadError) {
    if (error.status === 413) return d.uploadTooLarge;
    if (error.status === 409) return d.uploadExpired;
    return d.uploadFailed;
  }
  if (error instanceof ApiError) {
    const codes = new Set(error.fieldErrors.map((field) => field.code));
    if (codes.has("HOSTING_UNAVAILABLE")) return d.hostingMissing;
    if (codes.has("CREDENTIAL_MISSING")) return d.credentialMissing;
    if (codes.has("CREDENTIAL_REJECTED")) return d.credentialRejected;
    if (codes.has("UPLOAD_INCOMPLETE")) return d.uploadIncomplete;
    if (error.status === 403) return d.forbidden;
    if (error.status === 404) return d.notFound;
    if (error.status === 409) return d.conflict;
    if (error.status === 413) return d.overLimit;
    if (error.status === 507) return d.storageFull;
    if (error.status === 422) return d.invalidInput;
  }
  return d.failedGeneric;
}

export function failureCodeMessage(code: string | null, t: Pick<Messages, "studioFeatures"> = ko): string {
  const d = t.studioFeatures.deploy;
  switch (code) {
    case "provider_unauthorized":
      return d.failureUnauthorized;
    case "provider_rejected":
      return d.failureRejected;
    case "provider_unavailable":
      return d.failureUnavailable;
    case "upload_expired":
      return d.failureUploadExpired;
    case "publish_interrupted":
      return d.failureInterrupted;
    case "credential_missing":
      return d.failureCredentialMissing;
    default:
      return d.failureDefault;
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
