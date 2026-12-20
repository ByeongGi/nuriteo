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

/** Checks the files against the instance limits before anything is sent; a Korean message, or undefined. */
export function checkDeployableFiles(files: readonly DeployableFile[], limits: SiteLimits): string | undefined {
  if (files.length === 0) return "배포할 파일이 없습니다. 빌드 결과 폴더를 확인하세요.";
  if (!files.some((file) => file.path === "index.html")) {
    return "결과 폴더 맨 위에 index.html이 없습니다. 출력 폴더 설정을 확인하세요.";
  }
  if (files.length > limits.maxFiles) return `파일이 ${limits.maxFiles.toLocaleString("ko-KR")}개를 넘어 배포할 수 없습니다.`;
  const invalid = files.find((file) => !isDeploymentFilePath(file.path));
  if (invalid !== undefined) return `배포할 수 없는 파일 이름이 있습니다: ${invalid.path}`;
  const large = files.find((file) => file.bytes.byteLength > limits.maxFileBytes);
  if (large !== undefined) return `${large.path} 파일이 ${formatBytes(limits.maxFileBytes)}보다 커서 배포할 수 없습니다.`;
  const total = files.reduce((sum, file) => sum + file.bytes.byteLength, 0);
  if (total > limits.maxTotalBytes) return `결과물이 모두 ${formatBytes(total)}로 한도 ${formatBytes(limits.maxTotalBytes)}를 넘습니다.`;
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
  const hashed = await Promise.all(request.files.map(async (file) => ({ ...file, sha256: await sha256Hex(file.bytes) })));
  const created = await createSiteDeployment(request.client, {
    ...request.project,
    target: request.target,
    spaFallback: request.spaFallback,
    files: hashed.map((file) => ({ path: file.path, size: file.bytes.byteLength, sha256: file.sha256 }))
  }, { csrfToken: request.csrfToken });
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
      const response = await fetchImplementation(`/api/v1${siteDeploymentFilePath({ ...request.project, deploymentId, sha256: sha })}`, {
        body: new Blob([bytes as Uint8Array<ArrayBuffer>]),
        credentials: "same-origin",
        headers: { "content-type": "application/octet-stream", "x-csrf-token": request.csrfToken },
        method: "PUT"
      });
      if (response.status !== 204) throw new DeployUploadError(response.status);
      done += 1;
      request.onProgress?.({ phase: "uploading", done, total });
    }
  }
  await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, Math.max(total, 1)) }, () => worker()));
  request.onProgress?.({ phase: "finalizing" });
  let deployment = (await finalizeSiteDeployment(request.client, {
    ...request.project,
    deploymentId,
    promote: request.promote
  }, { csrfToken: request.csrfToken })).data;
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

/** A Korean message for a failed deploy step. */
export function deployErrorMessage(error: unknown): string {
  if (error instanceof DeployUploadError) {
    if (error.status === 413) return "파일이 너무 커서 올리지 못했습니다.";
    if (error.status === 409) return "업로드 시간이 지나 배포가 취소되었습니다. 다시 배포하세요.";
    return "파일을 올리지 못했습니다. 잠시 후 다시 시도하세요.";
  }
  if (error instanceof ApiError) {
    const codes = new Set(error.fieldErrors.map((field) => field.code));
    if (codes.has("HOSTING_UNAVAILABLE")) return "이 서버에는 Nuriteo 호스팅이 설정되어 있지 않습니다. 관리자에게 문의하세요.";
    if (codes.has("CREDENTIAL_MISSING")) return "먼저 배포 대상 서비스의 토큰을 연결하세요.";
    if (codes.has("CREDENTIAL_REJECTED")) return "토큰이 거부되었습니다. 토큰과 권한을 확인하세요.";
    if (codes.has("UPLOAD_INCOMPLETE")) return "일부 파일이 올라가지 않았습니다. 다시 배포하세요.";
    if (error.status === 403) return "이 프로젝트를 배포할 권한이 없습니다.";
    if (error.status === 404) return "프로젝트나 배포를 찾을 수 없습니다.";
    if (error.status === 409) return "지금은 이 작업을 할 수 없습니다. 목록을 새로 고친 뒤 다시 시도하세요.";
    if (error.status === 413) return "파일 수, 크기 또는 보관 중인 배포 수가 한도를 넘었습니다. 오래된 배포를 지우거나 결과물을 줄이세요.";
    if (error.status === 507) return "워크스페이스 저장 공간이 부족합니다.";
    if (error.status === 422) return "입력값을 확인하세요.";
  }
  return "배포하지 못했습니다. 잠시 후 다시 시도하세요.";
}

export function failureCodeMessage(code: string | null): string {
  switch (code) {
    case "provider_unauthorized": return "토큰이 거부되었습니다";
    case "provider_rejected": return "서비스가 배포를 거절했습니다";
    case "provider_unavailable": return "서비스에 연결하지 못했습니다";
    case "upload_expired": return "업로드 시간이 지났습니다";
    case "publish_interrupted": return "게시가 중단되었습니다";
    case "credential_missing": return "토큰이 연결되어 있지 않습니다";
    default: return "배포에 실패했습니다";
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
