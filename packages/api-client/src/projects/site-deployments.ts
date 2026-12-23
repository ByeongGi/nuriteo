import { mutationOptions } from "../browser-mutation.ts";
import type { BrowserMutationOptions } from "../browser-mutation.ts";
import {
  type ApiEmptyResult,
  type ApiResult,
  type DomainRequestOptions,
  invalidResponse,
  requireNoContent,
  validatedResult,
  validatedResultForStatus
} from "../domain.ts";
import { ApiConfigurationError } from "../errors.ts";
import type { ApiClient } from "../types.ts";
import {
  readBoolean,
  readBoundedArray,
  readBoundedString,
  readEnum,
  readExactRecord,
  readNullableUtcTimestamp,
  readPositiveInteger,
  readUtcTimestamp,
  readUuidV7
} from "../validation.ts";
import type { ProjectOwner } from "./projects.ts";

export const DEPLOYMENT_TARGETS = ["nuriteo", "netlify", "vercel"] as const;
export const DEPLOYMENT_STATES = ["uploading", "publishing", "ready", "failed"] as const;
export const DEPLOY_PROVIDERS = ["netlify", "vercel"] as const;
const MAX_DEPLOYMENTS_LISTED = 50;
const MAX_FILES = 2_000;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOKEN_BYTES = 4_096;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const SITE_URL = /^https?:\/\/[a-z0-9.-]+(?::\d{1,5})?$/u;
const FAILURE_CODE = /^[a-z_]{1,64}$/u;
const MAX_BUILD_COMMAND_CHARS = 200;
const encoder = new TextEncoder();

export type DeploymentTarget = (typeof DEPLOYMENT_TARGETS)[number];
export type DeploymentState = (typeof DEPLOYMENT_STATES)[number];
export type DeployProvider = (typeof DEPLOY_PROVIDERS)[number];

export interface SiteProjectInput {
  readonly owner: ProjectOwner;
  readonly projectId: string;
}

export interface SiteLimits {
  readonly maxFiles: number;
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
  readonly maxDeployments: number;
}

export interface ProjectSite {
  readonly hostingAvailable: boolean;
  readonly url: string | null;
  readonly outputDirectory: string;
  readonly buildCommand: string | null;
  readonly spaFallback: boolean;
  readonly currentDeploymentId: string | null;
  readonly limits: SiteLimits;
}

export interface SiteSettingsInput extends SiteProjectInput {
  readonly outputDirectory: string;
  readonly buildCommand: string | null;
  readonly spaFallback: boolean;
}

export interface SiteDeployment {
  readonly id: string;
  readonly target: DeploymentTarget;
  readonly state: DeploymentState;
  readonly spaFallback: boolean;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly createdAt: string;
  readonly readyAt: string | null;
  readonly createdByDisplayName: string | null;
  readonly url: string | null;
  readonly isCurrent: boolean;
  readonly failureCode: string | null;
}

export interface SiteDeploymentCollection {
  readonly items: readonly SiteDeployment[];
}

export interface DeploymentFile {
  /** Relative path inside the output directory, `/`-separated. */
  readonly path: string;
  readonly size: number;
  /** Lowercase hex SHA-256 of the content. */
  readonly sha256: string;
}

export interface CreateDeploymentInput extends SiteProjectInput {
  readonly target: DeploymentTarget;
  readonly spaFallback: boolean;
  readonly files: readonly DeploymentFile[];
}

export interface CreatedDeployment {
  readonly deployment: SiteDeployment;
  /** Distinct contents the browser must upload before finalizing. */
  readonly uploadSha256: readonly string[];
}

export interface DeploymentInput extends SiteProjectInput {
  readonly deploymentId: string;
}

export interface FinalizeDeploymentInput extends DeploymentInput {
  readonly promote: boolean;
}

export interface DeployCredential {
  readonly provider: DeployProvider;
  readonly accountName: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DeployCredentialCollection {
  readonly items: readonly DeployCredential[];
}

export async function getProjectSite(
  client: ApiClient,
  input: SiteProjectInput,
  options: DomainRequestOptions = {}
): Promise<ApiResult<ProjectSite>> {
  return validatedResult(await client.get<unknown>(`${projectPath(input)}/site`, options), parseSite);
}

export async function updateProjectSite(
  client: ApiClient,
  input: SiteSettingsInput,
  options: BrowserMutationOptions
): Promise<ApiResult<ProjectSite>> {
  const body = {
    outputDirectory: validateOutputDirectory(input.outputDirectory),
    buildCommand: validateBuildCommand(input.buildCommand),
    spaFallback: validateBoolean(input.spaFallback)
  };
  return validatedResult(
    await client.put<unknown, unknown>(`${projectPath(input)}/site`, body, mutationOptions(options)),
    parseSite
  );
}

export async function listSiteDeployments(
  client: ApiClient,
  input: SiteProjectInput,
  options: DomainRequestOptions = {}
): Promise<ApiResult<SiteDeploymentCollection>> {
  return validatedResult(
    await client.get<unknown>(`${projectPath(input)}/deployments`, options),
    parseDeploymentCollection
  );
}

export async function createSiteDeployment(
  client: ApiClient,
  input: CreateDeploymentInput,
  options: BrowserMutationOptions
): Promise<ApiResult<CreatedDeployment>> {
  const target = validateTarget(input.target);
  const files = validateFiles(input.files);
  const response = await client.post<unknown, unknown>(
    `${projectPath(input)}/deployments`,
    { target, spaFallback: validateBoolean(input.spaFallback), files },
    mutationOptions(options)
  );
  const parsed = validatedResultForStatus(response, 201, parseCreated);
  const expected = new Set(files.map((file) => file.sha256));
  if (
    parsed.data.deployment.target !== target ||
    parsed.data.deployment.state !== "uploading" ||
    parsed.data.uploadSha256.some((sha) => !expected.has(sha))
  ) {
    throw invalidResponse(response);
  }
  return parsed;
}

/**
 * Returns the API path one file's content is `PUT` to as
 * `application/octet-stream`. The JSON client does not send binary bodies.
 */
export function siteDeploymentFilePath(input: DeploymentInput & { readonly sha256: string }): `/${string}` {
  return `${deploymentPath(input)}/files/${validateSha256(input.sha256)}`;
}

export async function finalizeSiteDeployment(
  client: ApiClient,
  input: FinalizeDeploymentInput,
  options: BrowserMutationOptions
): Promise<ApiResult<SiteDeployment>> {
  const response = await client.post<unknown, unknown>(
    `${deploymentPath(input)}/finalize`,
    { promote: validateBoolean(input.promote) },
    mutationOptions(options)
  );
  const parsed = validatedResult(response, parseDeployment);
  if (parsed.data.id !== input.deploymentId) throw invalidResponse(response);
  return parsed;
}

export async function promoteSiteDeployment(
  client: ApiClient,
  input: DeploymentInput,
  options: BrowserMutationOptions
): Promise<ApiResult<SiteDeployment>> {
  const response = await client.post<unknown, unknown>(
    `${deploymentPath(input)}/promote`,
    undefined,
    mutationOptions(options)
  );
  const parsed = validatedResult(response, parseDeployment);
  if (parsed.data.id !== input.deploymentId || !parsed.data.isCurrent) throw invalidResponse(response);
  return parsed;
}

export async function deleteSiteDeployment(
  client: ApiClient,
  input: DeploymentInput,
  options: BrowserMutationOptions
): Promise<ApiEmptyResult> {
  return requireNoContent(
    await client.request<unknown, unknown>("DELETE", deploymentPath(input), mutationOptions(options))
  );
}

export async function listDeployCredentials(
  client: ApiClient,
  options: DomainRequestOptions = {}
): Promise<ApiResult<DeployCredentialCollection>> {
  return validatedResult(await client.get<unknown>("/me/deploy-credentials", options), (value) => {
    const record = readExactRecord(value, ["items"]);
    return { items: readBoundedArray(record, "items", DEPLOY_PROVIDERS.length).map(parseCredential) };
  });
}

export async function connectDeployCredential(
  client: ApiClient,
  input: { readonly provider: DeployProvider; readonly token: string },
  options: BrowserMutationOptions
): Promise<ApiResult<DeployCredential>> {
  const provider = validateProvider(input.provider);
  const token = typeof input.token === "string" ? input.token.trim() : "";
  if (token === "" || encoder.encode(token).length > MAX_TOKEN_BYTES || /[\s\p{Cc}]/u.test(token)) {
    throw new ApiConfigurationError("The deploy token is invalid.");
  }
  const response = await client.put<unknown, unknown>(
    `/me/deploy-credentials/${provider}`,
    { token },
    mutationOptions(options)
  );
  const parsed = validatedResult(response, parseCredential);
  if (parsed.data.provider !== provider) throw invalidResponse(response);
  return parsed;
}

export async function disconnectDeployCredential(
  client: ApiClient,
  input: { readonly provider: DeployProvider },
  options: BrowserMutationOptions
): Promise<ApiEmptyResult> {
  return requireNoContent(
    await client.request<unknown, unknown>(
      "DELETE",
      `/me/deploy-credentials/${validateProvider(input.provider)}`,
      mutationOptions(options)
    )
  );
}

/** True when `path` is a file path Core accepts inside a deployment. */
export function isDeploymentFilePath(path: string): boolean {
  if (typeof path !== "string" || path.length === 0 || encoder.encode(path).length > 512) return false;
  if (/[\p{Cc}\\?#%]/u.test(path)) return false;
  return path.split("/").every(validSegment);
}

function validSegment(segment: string): boolean {
  return segment !== "" && segment !== "." && segment !== ".." && encoder.encode(segment).length <= 255;
}

function parseSite(value: unknown): ProjectSite {
  const record = readExactRecord(value, [
    "buildCommand",
    "currentDeploymentId",
    "hostingAvailable",
    "limits",
    "outputDirectory",
    "spaFallback",
    "url"
  ]);
  const limits = readExactRecord(record.limits, ["maxDeployments", "maxFileBytes", "maxFiles", "maxTotalBytes"]);
  const hostingAvailable = readBoolean(record, "hostingAvailable");
  const url = readNullableUrl(record, "url");
  if (hostingAvailable !== (url !== null)) throw new TypeError("invalid site URL");
  return {
    hostingAvailable,
    url,
    outputDirectory: readOutputDirectory(record, "outputDirectory"),
    buildCommand:
      record.buildCommand === null ? null : readBoundedString(record, "buildCommand", 4 * MAX_BUILD_COMMAND_CHARS),
    spaFallback: readBoolean(record, "spaFallback"),
    currentDeploymentId: record.currentDeploymentId === null ? null : readUuidV7(record, "currentDeploymentId"),
    limits: {
      maxFiles: readPositiveInteger(limits, "maxFiles"),
      maxFileBytes: readPositiveInteger(limits, "maxFileBytes"),
      maxTotalBytes: readPositiveInteger(limits, "maxTotalBytes"),
      maxDeployments: readPositiveInteger(limits, "maxDeployments")
    }
  };
}

function parseDeploymentCollection(value: unknown): SiteDeploymentCollection {
  const record = readExactRecord(value, ["items"]);
  const items = readBoundedArray(record, "items", MAX_DEPLOYMENTS_LISTED).map(parseDeployment);
  if (items.filter((item) => item.isCurrent).length > 1) throw new TypeError("several current deployments");
  return { items };
}

function parseCreated(value: unknown): CreatedDeployment {
  const record = readExactRecord(value, ["deployment", "uploadSha256"]);
  const uploadSha256 = readBoundedArray(record, "uploadSha256", MAX_FILES).map((sha) => {
    if (typeof sha !== "string" || !SHA256_HEX.test(sha)) throw new TypeError("invalid digest");
    return sha;
  });
  return { deployment: parseDeployment(record.deployment), uploadSha256 };
}

function parseDeployment(value: unknown): SiteDeployment {
  const record = readExactRecord(value, [
    "createdAt",
    "createdByDisplayName",
    "failureCode",
    "fileCount",
    "id",
    "isCurrent",
    "readyAt",
    "spaFallback",
    "state",
    "target",
    "totalBytes",
    "url"
  ]);
  const state = readEnum(record, "state", DEPLOYMENT_STATES);
  const failureCode = record.failureCode === null ? null : readBoundedString(record, "failureCode", 64);
  if (failureCode !== null && (!FAILURE_CODE.test(failureCode) || state !== "failed")) {
    throw new TypeError("invalid failure code");
  }
  const isCurrent = readBoolean(record, "isCurrent");
  if (isCurrent && state !== "ready") throw new TypeError("invalid current deployment");
  return {
    id: readUuidV7(record, "id"),
    target: readEnum(record, "target", DEPLOYMENT_TARGETS),
    state,
    spaFallback: readBoolean(record, "spaFallback"),
    fileCount: readPositiveInteger(record, "fileCount", MAX_FILES),
    totalBytes: readNonNegativeInteger(record, "totalBytes"),
    createdAt: readUtcTimestamp(record, "createdAt"),
    readyAt: readNullableUtcTimestamp(record, "readyAt"),
    createdByDisplayName:
      record.createdByDisplayName === null ? null : readBoundedString(record, "createdByDisplayName", 400),
    url: readNullableUrl(record, "url"),
    isCurrent,
    failureCode
  };
}

function parseCredential(value: unknown): DeployCredential {
  const record = readExactRecord(value, ["accountName", "createdAt", "provider", "updatedAt"]);
  return {
    provider: readEnum(record, "provider", DEPLOY_PROVIDERS),
    accountName: readBoundedString(record, "accountName", 800),
    createdAt: readUtcTimestamp(record, "createdAt"),
    updatedAt: readUtcTimestamp(record, "updatedAt")
  };
}

function readNullableUrl(record: Record<string, unknown>, key: string): string | null {
  if (record[key] === null) return null;
  const value = readBoundedString(record, key, 2_048);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError("invalid URL");
  }
  if (url.protocol === "https:" || (url.protocol === "http:" && url.hostname.endsWith("localhost"))) {
    if (url.username === "" && url.password === "" && (SITE_URL.test(value) || url.protocol === "https:")) {
      return value;
    }
  }
  throw new TypeError("invalid URL");
}

function readOutputDirectory(record: Record<string, unknown>, key: string): string {
  const value = readBoundedString(record, key, 200);
  if (value === ".") return value;
  if (/[\p{Cc}\\]/u.test(value) || !value.split("/").every(validSegment)) {
    throw new TypeError("invalid output directory");
  }
  return value;
}

function readNonNegativeInteger(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new TypeError("invalid integer");
  return value as number;
}

function validateFiles(files: readonly DeploymentFile[]): DeploymentFile[] {
  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_FILES) {
    throw new ApiConfigurationError("A deployment needs between 1 and 2000 files.");
  }
  const seen = new Set<string>();
  return files.map((file) => {
    if (
      !isDeploymentFilePath(file.path) ||
      seen.has(file.path) ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      file.size > MAX_FILE_BYTES ||
      !SHA256_HEX.test(file.sha256)
    ) {
      throw new ApiConfigurationError(`The deployment file ${String(file.path)} is invalid.`);
    }
    seen.add(file.path);
    return { path: file.path, size: file.size, sha256: file.sha256 };
  });
}

function validateOutputDirectory(value: string): string {
  try {
    return readOutputDirectory({ value }, "value");
  } catch {
    throw new ApiConfigurationError("The output directory is invalid.");
  }
}

function validateBuildCommand(value: string | null): string | null {
  if (value === null) return null;
  if (typeof value !== "string") throw new ApiConfigurationError("The build command is invalid.");
  const command = value.trim();
  if (command === "" || [...command].length > MAX_BUILD_COMMAND_CHARS || /\p{Cc}/u.test(command)) {
    throw new ApiConfigurationError("The build command is invalid.");
  }
  return command;
}

function validateBoolean(value: boolean): boolean {
  if (typeof value !== "boolean") throw new ApiConfigurationError("The flag is invalid.");
  return value;
}

function validateTarget(value: DeploymentTarget): DeploymentTarget {
  if (!DEPLOYMENT_TARGETS.includes(value)) throw new ApiConfigurationError("The deployment target is invalid.");
  return value;
}

function validateProvider(value: DeployProvider): DeployProvider {
  if (!DEPLOY_PROVIDERS.includes(value)) throw new ApiConfigurationError("The deploy provider is invalid.");
  return value;
}

function validateSha256(value: string): string {
  if (typeof value !== "string" || !SHA256_HEX.test(value)) {
    throw new ApiConfigurationError("The content digest is invalid.");
  }
  return value;
}

function validateId(value: string): string {
  try {
    return readUuidV7({ value }, "value");
  } catch {
    throw new ApiConfigurationError("The deployment identifier is invalid.");
  }
}

function projectPath(input: SiteProjectInput): `/${string}` {
  const owner = input.owner;
  if (
    typeof owner !== "object" ||
    owner === null ||
    (owner.ownerType !== "user" && owner.ownerType !== "organization")
  ) {
    throw new ApiConfigurationError("The Project owner is invalid.");
  }
  const segment = owner.ownerType === "user" ? "users" : "organizations";
  return `/workspaces/${segment}/${validateId(owner.ownerId)}/projects/${validateId(input.projectId)}`;
}

function deploymentPath(input: DeploymentInput): `/${string}` {
  return `${projectPath(input)}/deployments/${validateId(input.deploymentId)}`;
}
