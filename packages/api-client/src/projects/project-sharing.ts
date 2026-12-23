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
import type { ProjectOwner, ProjectTemplateId } from "./projects.ts";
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

const SHARE_TOKEN = /^nrt_share_[A-Za-z0-9_-]{43}$/u;
const PUBLIC_ID = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;
const PROJECT_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/u;
const SHARE_SCOPES = ["anyone", "organization"] as const;
const SHARE_STATES = ["active", "expired", "revoked"] as const;
const PROJECT_TEMPLATES = [
  "vite-react",
  "next-app",
  "vite-vue",
  "vite-svelte",
  "vite-vanilla",
  "node-express",
  "next-dashboard",
  "react-kanban",
  "express-chat"
] as const;
const OWNER_TYPES = ["user", "organization"] as const;
const ORIGIN_KINDS = ["project", "published-example"] as const;
const MAX_SHARE_LINKS = 50;
const MAX_EXPIRY_MS = 365 * 24 * 60 * 60 * 1000;

export type ProjectShareScope = (typeof SHARE_SCOPES)[number];
export type ProjectShareLinkState = (typeof SHARE_STATES)[number];
export type ProjectOriginKind = (typeof ORIGIN_KINDS)[number];

export interface DuplicatedProject {
  readonly id: string;
  readonly ownerType: ProjectOwner["ownerType"];
  readonly ownerId: string;
  readonly slug: string;
  readonly name: string;
  readonly state: "active";
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ProjectDuplicate {
  readonly project: DuplicatedProject;
  readonly idempotentRetry: boolean;
}

export interface ProjectDuplicateResult extends ApiResult<ProjectDuplicate> {
  readonly location: string;
}

export interface ProjectDuplicateDestination {
  readonly destinationOwner: ProjectOwner;
  readonly slug: string;
  readonly name: string;
  readonly idempotencyKey: string;
}

export interface SharingProjectInput {
  readonly owner: ProjectOwner;
  readonly projectId: string;
}

export interface DuplicateProjectInput extends SharingProjectInput, ProjectDuplicateDestination {}

export interface ShareLinkTokenInput {
  readonly token: string;
}

export interface DuplicateSharedProjectInput extends ShareLinkTokenInput, ProjectDuplicateDestination {}

export interface ProjectOriginSourceProject {
  readonly id: string;
  readonly ownerType: ProjectOwner["ownerType"];
  readonly ownerId: string;
}

export interface ProjectOrigin {
  readonly kind: ProjectOriginKind;
  readonly duplicatedAt: string;
  readonly sourceName: string | null;
  readonly sourceProject: ProjectOriginSourceProject | null;
  readonly sourcePublicId: string | null;
  readonly sourceVersionNumber: number | null;
}

export interface ProjectOriginView {
  readonly origin: ProjectOrigin | null;
}

export interface ProjectShareLink {
  readonly id: string;
  readonly scope: ProjectShareScope;
  readonly state: ProjectShareLinkState;
  readonly createdAt: string;
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
  readonly lastAccessedAt: string | null;
  readonly createdByDisplayName: string | null;
}

export interface ProjectShareLinkCollection {
  readonly items: readonly ProjectShareLink[];
}

export interface CreatedProjectShareLink {
  readonly link: ProjectShareLink;
  readonly token: string;
}

export interface CreateProjectShareLinkInput extends SharingProjectInput {
  readonly scope: ProjectShareScope;
  readonly expiresAt: string | null;
}

export interface RevokeProjectShareLinkInput extends SharingProjectInput {
  readonly linkId: string;
}

export interface SharedProject {
  readonly name: string;
  readonly template: ProjectTemplateId;
  readonly scope: ProjectShareScope;
  readonly expiresAt: string | null;
  readonly version: number;
  readonly hasContent: boolean;
}

/** Returns true when the value has the shape of a share-link bearer token. */
export function isProjectShareToken(value: unknown): value is string {
  return typeof value === "string" && SHARE_TOKEN.test(value);
}

/**
 * Returns the Core API path for the read-only share-link bundle. The normal
 * API client deliberately does not buffer this binary response.
 */
export function projectShareLinkContentPath(input: ShareLinkTokenInput): `/${string}` {
  return `/project-share-links/${validateToken(input.token)}/content`;
}

export async function duplicateProject(
  client: ApiClient,
  input: DuplicateProjectInput,
  options: BrowserMutationOptions
): Promise<ProjectDuplicateResult> {
  return postDuplicate(
    client,
    `${projectPath(validateOwner(input.owner), validateId(input.projectId))}/duplicates`,
    input,
    options
  );
}

export async function duplicateSharedProject(
  client: ApiClient,
  input: DuplicateSharedProjectInput,
  options: BrowserMutationOptions
): Promise<ProjectDuplicateResult> {
  return postDuplicate(client, `/project-share-links/${validateToken(input.token)}/duplicates`, input, options);
}

export async function getProjectOrigin(
  client: ApiClient,
  input: SharingProjectInput,
  options: DomainRequestOptions = {}
): Promise<ApiResult<ProjectOriginView>> {
  const path = `${projectPath(validateOwner(input.owner), validateId(input.projectId))}/origin` as const;
  return validatedResult(await client.get<unknown>(path, options), parseOriginView);
}

export async function listProjectShareLinks(
  client: ApiClient,
  input: SharingProjectInput,
  options: DomainRequestOptions = {}
): Promise<ApiResult<ProjectShareLinkCollection>> {
  return validatedResult(await client.get<unknown>(shareLinksPath(input), options), parseShareLinkCollection);
}

export async function createProjectShareLink(
  client: ApiClient,
  input: CreateProjectShareLinkInput,
  options: BrowserMutationOptions
): Promise<ApiResult<CreatedProjectShareLink>> {
  const owner = validateOwner(input.owner);
  const scope = validateScope(input.scope);
  if (scope === "organization" && owner.ownerType !== "organization") {
    throw new ApiConfigurationError("Organization share links require an Organization Project.");
  }
  const expiresAt = validateExpiry(input.expiresAt);
  const response = await client.post<unknown, unknown>(
    shareLinksPath(input),
    { scope, expiresAt },
    mutationOptions(options)
  );
  const parsed = validatedResultForStatus(response, 201, parseCreatedShareLink);
  if (parsed.data.link.scope !== scope || parsed.data.link.state !== "active") {
    throw invalidResponse(response);
  }
  return parsed;
}

export async function revokeProjectShareLink(
  client: ApiClient,
  input: RevokeProjectShareLinkInput,
  options: BrowserMutationOptions
): Promise<ApiEmptyResult> {
  const response = await client.request<unknown, unknown>(
    "DELETE",
    `${shareLinksPath(input)}/${validateId(input.linkId)}`,
    mutationOptions(options)
  );
  return requireNoContent(response);
}

export async function getSharedProject(
  client: ApiClient,
  input: ShareLinkTokenInput,
  options: DomainRequestOptions = {}
): Promise<ApiResult<SharedProject>> {
  return validatedResult(
    await client.get<unknown>(`/project-share-links/${validateToken(input.token)}`, options),
    parseSharedProject
  );
}

async function postDuplicate(
  client: ApiClient,
  path: `/${string}`,
  input: ProjectDuplicateDestination,
  options: BrowserMutationOptions
): Promise<ProjectDuplicateResult> {
  const destinationOwner = validateOwner(input.destinationOwner);
  const slug = validateSlug(input.slug);
  const name = validateName(input.name);
  const idempotencyKey = validateIdempotencyKey(input.idempotencyKey);
  const response = await client.post<unknown, unknown>(
    path,
    { destinationOwner, slug, name },
    mutationOptions(options, { "idempotency-key": idempotencyKey })
  );
  if (response.status !== 200 && response.status !== 201) {
    throw invalidResponse(response);
  }
  const parsed = validatedResultForStatus(response, response.status, parseDuplicate);
  const expectedStatus = parsed.data.idempotentRetry ? 200 : 201;
  if (
    response.status !== expectedStatus ||
    parsed.data.project.ownerType !== destinationOwner.ownerType ||
    parsed.data.project.ownerId !== destinationOwner.ownerId ||
    parsed.data.project.slug !== slug ||
    parsed.data.project.name !== name
  ) {
    throw invalidResponse(response);
  }
  const expectedLocation = `/api/v1${projectPath(destinationOwner, parsed.data.project.id)}`;
  const location = response.headers.get("location");
  if (location !== expectedLocation) {
    throw invalidResponse(response);
  }
  return { ...parsed, location };
}

function parseDuplicate(value: unknown): ProjectDuplicate {
  const record = readExactRecord(value, ["idempotentRetry", "project"]);
  return {
    project: parseDuplicatedProject(record.project),
    idempotentRetry: readBoolean(record, "idempotentRetry")
  };
}

function parseDuplicatedProject(value: unknown): DuplicatedProject {
  const record = readExactRecord(value, [
    "createdAt",
    "id",
    "name",
    "ownerId",
    "ownerType",
    "slug",
    "state",
    "updatedAt",
    "version"
  ]);
  const createdAt = readUtcTimestamp(record, "createdAt");
  const updatedAt = readUtcTimestamp(record, "updatedAt");
  if (Date.parse(createdAt) > Date.parse(updatedAt)) {
    throw new TypeError("invalid duplicated Project timestamp order");
  }
  return {
    id: readUuidV7(record, "id"),
    ownerType: readEnum(record, "ownerType", OWNER_TYPES),
    ownerId: readUuidV7(record, "ownerId"),
    slug: readSlug(record, "slug"),
    name: readName(record, "name"),
    state: readEnum(record, "state", ["active"] as const),
    version: readPositiveInteger(record, "version"),
    createdAt,
    updatedAt
  };
}

function parseOriginView(value: unknown): ProjectOriginView {
  const record = readExactRecord(value, ["origin"]);
  return { origin: record.origin === null ? null : parseOrigin(record.origin) };
}

function parseOrigin(value: unknown): ProjectOrigin {
  const record = readExactRecord(value, [
    "duplicatedAt",
    "kind",
    "sourceName",
    "sourceProject",
    "sourcePublicId",
    "sourceVersionNumber"
  ]);
  const kind = readEnum(record, "kind", ORIGIN_KINDS);
  const origin: ProjectOrigin = {
    kind,
    duplicatedAt: readUtcTimestamp(record, "duplicatedAt"),
    sourceName: record.sourceName === null ? null : readName(record, "sourceName"),
    sourceProject: record.sourceProject === null ? null : parseSourceProject(record.sourceProject),
    sourcePublicId: record.sourcePublicId === null ? null : readPublicId(record, "sourcePublicId"),
    sourceVersionNumber: record.sourceVersionNumber === null ? null : readPositiveInteger(record, "sourceVersionNumber")
  };
  const consistent =
    kind === "project"
      ? origin.sourcePublicId === null && origin.sourceVersionNumber === null
      : origin.sourceProject === null && origin.sourcePublicId !== null;
  if (!consistent) {
    throw new TypeError("invalid Project origin");
  }
  return origin;
}

function parseSourceProject(value: unknown): ProjectOriginSourceProject {
  const record = readExactRecord(value, ["id", "ownerId", "ownerType"]);
  return {
    id: readUuidV7(record, "id"),
    ownerType: readEnum(record, "ownerType", OWNER_TYPES),
    ownerId: readUuidV7(record, "ownerId")
  };
}

function parseShareLinkCollection(value: unknown): ProjectShareLinkCollection {
  const record = readExactRecord(value, ["items"]);
  return {
    items: readBoundedArray(record, "items", MAX_SHARE_LINKS).map(parseShareLink)
  };
}

function parseCreatedShareLink(value: unknown): CreatedProjectShareLink {
  const record = readExactRecord(value, ["link", "token"]);
  const token = readBoundedString(record, "token", 53);
  if (!SHARE_TOKEN.test(token)) {
    throw new TypeError("invalid share token");
  }
  return { link: parseShareLink(record.link), token };
}

function parseShareLink(value: unknown): ProjectShareLink {
  const record = readExactRecord(value, [
    "createdAt",
    "createdByDisplayName",
    "expiresAt",
    "id",
    "lastAccessedAt",
    "revokedAt",
    "scope",
    "state"
  ]);
  const link: ProjectShareLink = {
    id: readUuidV7(record, "id"),
    scope: readEnum(record, "scope", SHARE_SCOPES),
    state: readEnum(record, "state", SHARE_STATES),
    createdAt: readUtcTimestamp(record, "createdAt"),
    expiresAt: readNullableUtcTimestamp(record, "expiresAt"),
    revokedAt: readNullableUtcTimestamp(record, "revokedAt"),
    lastAccessedAt: readNullableUtcTimestamp(record, "lastAccessedAt"),
    createdByDisplayName:
      record.createdByDisplayName === null
        ? null
        : readBoundedString(record, "createdByDisplayName", 800, { maxCharacters: 200 })
  };
  if ((link.state === "revoked") !== (link.revokedAt !== null)) {
    throw new TypeError("invalid share link lifecycle");
  }
  return link;
}

function parseSharedProject(value: unknown): SharedProject {
  const record = readExactRecord(value, ["expiresAt", "hasContent", "name", "scope", "template", "version"]);
  return {
    name: readName(record, "name"),
    template: readEnum(record, "template", PROJECT_TEMPLATES),
    scope: readEnum(record, "scope", SHARE_SCOPES),
    expiresAt: readNullableUtcTimestamp(record, "expiresAt"),
    version: readPositiveInteger(record, "version"),
    hasContent: readBoolean(record, "hasContent")
  };
}

function shareLinksPath(input: SharingProjectInput): `/${string}` {
  return `${projectPath(validateOwner(input.owner), validateId(input.projectId))}/share-links`;
}

function projectPath(owner: ProjectOwner, projectId: string): `/${string}` {
  const ownerSegment = owner.ownerType === "user" ? "users" : "organizations";
  return `/workspaces/${ownerSegment}/${owner.ownerId}/projects/${projectId}`;
}

function validateOwner(owner: ProjectOwner): ProjectOwner {
  if (
    typeof owner !== "object" ||
    owner === null ||
    (owner.ownerType !== "user" && owner.ownerType !== "organization")
  ) {
    throw new ApiConfigurationError("The Project owner is invalid.");
  }
  return { ownerType: owner.ownerType, ownerId: validateId(owner.ownerId) } as ProjectOwner;
}

function validateId(value: string): string {
  try {
    return readUuidV7({ value }, "value");
  } catch {
    throw new ApiConfigurationError("The Project sharing identifier is invalid.");
  }
}

function validateToken(value: string): string {
  if (!isProjectShareToken(value)) {
    throw new ApiConfigurationError("The share link token is invalid.");
  }
  return value;
}

function validateScope(value: ProjectShareScope): ProjectShareScope {
  if (!SHARE_SCOPES.includes(value)) {
    throw new ApiConfigurationError("The share link scope is invalid.");
  }
  return value;
}

function validateExpiry(value: string | null): string | null {
  if (value === null) return null;
  let normalized: string;
  try {
    normalized = readUtcTimestamp({ value }, "value");
  } catch {
    throw new ApiConfigurationError("The share link expiry is invalid.");
  }
  const delta = Date.parse(normalized) - Date.now();
  if (delta <= 0 || delta > MAX_EXPIRY_MS) {
    throw new ApiConfigurationError("The share link expiry is out of range.");
  }
  return normalized;
}

function validateName(value: string): string {
  try {
    return readName({ value }, "value");
  } catch {
    throw new ApiConfigurationError("The Project name is invalid.");
  }
}

function readName(record: Record<string, unknown>, key: string): string {
  const value = readBoundedString(record, key, 800, { maxCharacters: 200 });
  if (value !== value.trim()) {
    throw new TypeError("invalid Project name");
  }
  return value;
}

function validateSlug(value: string): string {
  try {
    return readSlug({ value }, "value");
  } catch {
    throw new ApiConfigurationError("The Project slug is invalid.");
  }
}

function readSlug(record: Record<string, unknown>, key: string): string {
  const value = readBoundedString(record, key, 63);
  if (!PROJECT_SLUG.test(value)) {
    throw new TypeError("invalid Project slug");
  }
  return value;
}

function readPublicId(record: Record<string, unknown>, key: string): string {
  const value = readBoundedString(record, key, 43);
  if (!PUBLIC_ID.test(value)) {
    throw new TypeError("invalid Published Example public identifier");
  }
  return value;
}

function validateIdempotencyKey(value: string): string {
  if (typeof value !== "string" || !IDEMPOTENCY_KEY.test(value)) {
    throw new ApiConfigurationError("The duplicate idempotency key is invalid.");
  }
  return value;
}
