import { mutationOptions } from "../browser-mutation.ts";
import type { BrowserMutationOptions } from "../browser-mutation.ts";
import {
  type ApiEmptyResult,
  type ApiResult,
  type DomainRequestOptions,
  requireNoContent,
  validatedResult
} from "../domain.ts";
import { ApiConfigurationError } from "../errors.ts";
import type { ApiClient } from "../types.ts";
import {
  readBoolean,
  readBoundedArray,
  readEnum,
  readExactRecord,
  readPositiveInteger,
  readUtcTimestamp,
  readUuidV7
} from "../validation.ts";
import type { ProjectOwner } from "./projects.ts";

/** The server's limits (crates/nuriteo-server/src/project/environment.rs). */
export const ENVIRONMENT_VARIABLE_LIMITS = {
  maxVariables: 100,
  maxValueBytes: 32 * 1024,
  maxTotalBytes: 128 * 1024,
  maxNameBytes: 128
} as const;

/** Names the Studio runtime sets itself; the server refuses them. */
export const RESERVED_ENVIRONMENT_NAMES: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "PWD",
  "OLDPWD",
  "SHELL",
  "SHLVL",
  "USER",
  "LOGNAME",
  "TERM",
  "LANG",
  "HOSTNAME",
  "TMPDIR",
  "PORT",
  "INIT_CWD",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH"
]);
export const RESERVED_ENVIRONMENT_PREFIXES: readonly string[] = ["NURITEO_", "npm_", "__NEXT_", "__INTERNAL_"];

const ENVIRONMENT_KINDS = ["plain", "secret"] as const;
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const textEncoder = new TextEncoder();

export type EnvironmentVariableKind = (typeof ENVIRONMENT_KINDS)[number];

export type EnvironmentNameProblem = "invalid" | "reserved";

export interface EnvironmentVariable {
  readonly name: string;
  readonly kind: EnvironmentVariableKind;
  /** A plain variable's value, for writers and admins; null for secrets and for readers. */
  readonly value: string | null;
  readonly updatedAt: string;
}

export interface ProjectEnvironment {
  readonly canEdit: boolean;
  readonly items: readonly EnvironmentVariable[];
  readonly limits: {
    readonly maxVariables: number;
    readonly maxValueBytes: number;
    readonly maxTotalBytes: number;
  };
}

export interface RuntimeEnvironmentVariable {
  readonly name: string;
  readonly value: string;
  readonly secret: boolean;
}

export interface RuntimeEnvironment {
  readonly items: readonly RuntimeEnvironmentVariable[];
}

export interface ProjectEnvironmentInput {
  readonly owner: ProjectOwner;
  readonly projectId: string;
}

export interface WriteEnvironmentVariableInput extends ProjectEnvironmentInput {
  readonly name: string;
  readonly kind: EnvironmentVariableKind;
  readonly value: string;
}

export interface DeleteEnvironmentVariableInput extends ProjectEnvironmentInput {
  readonly name: string;
}

export interface ImportEnvironmentInput extends ProjectEnvironmentInput {
  readonly kind: EnvironmentVariableKind;
  readonly overwrite: boolean;
  readonly items: readonly { readonly name: string; readonly value: string }[];
}

/** Why a name would be refused, or undefined when the server accepts it. */
export function environmentNameProblem(name: string): EnvironmentNameProblem | undefined {
  if (
    typeof name !== "string" ||
    !ENVIRONMENT_NAME.test(name) ||
    textEncoder.encode(name).byteLength > ENVIRONMENT_VARIABLE_LIMITS.maxNameBytes
  )
    return "invalid";
  if (RESERVED_ENVIRONMENT_NAMES.has(name) || RESERVED_ENVIRONMENT_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    return "reserved";
  }
  return undefined;
}

export async function getProjectEnvironment(
  client: ApiClient,
  input: ProjectEnvironmentInput,
  options: DomainRequestOptions = {}
): Promise<ApiResult<ProjectEnvironment>> {
  const response = await client.get<unknown>(`${projectPath(input)}/environment`, options);
  return validatedResult(response, parseProjectEnvironment);
}

export async function writeEnvironmentVariable(
  client: ApiClient,
  input: WriteEnvironmentVariableInput,
  options: BrowserMutationOptions
): Promise<ApiResult<ProjectEnvironment>> {
  const response = await client.post<unknown, unknown>(
    `${projectPath(input)}/environment/variables`,
    { name: validateName(input.name), kind: validateKind(input.kind), value: validateValue(input.value, input.kind) },
    mutationOptions(options)
  );
  return validatedResult(response, parseProjectEnvironment);
}

export async function importEnvironmentVariables(
  client: ApiClient,
  input: ImportEnvironmentInput,
  options: BrowserMutationOptions
): Promise<ApiResult<ProjectEnvironment>> {
  if (
    !Array.isArray(input.items) ||
    input.items.length === 0 ||
    input.items.length > ENVIRONMENT_VARIABLE_LIMITS.maxVariables
  ) {
    throw new ApiConfigurationError("The environment import is invalid.");
  }
  const kind = validateKind(input.kind);
  const response = await client.post<unknown, unknown>(
    `${projectPath(input)}/environment/import`,
    {
      kind,
      overwrite: input.overwrite === true,
      items: input.items.map((item) => ({ name: validateName(item.name), value: validateValue(item.value, kind) }))
    },
    mutationOptions(options)
  );
  return validatedResult(response, parseProjectEnvironment);
}

export async function deleteEnvironmentVariable(
  client: ApiClient,
  input: DeleteEnvironmentVariableInput,
  options: BrowserMutationOptions
): Promise<ApiEmptyResult> {
  const response = await client.delete<unknown>(
    `${projectPath(input)}/environment/variables/${validateName(input.name)}`,
    mutationOptions(options)
  );
  return requireNoContent(response);
}

/**
 * Every variable with its value, secrets included, for the processes a Studio session starts.
 * The server answers 403 to anyone who cannot write the project.
 */
export async function getRuntimeEnvironment(
  client: ApiClient,
  input: ProjectEnvironmentInput,
  options: DomainRequestOptions = {}
): Promise<ApiResult<RuntimeEnvironment>> {
  const response = await client.get<unknown>(`${projectPath(input)}/runtime-environment`, options);
  return validatedResult(response, parseRuntimeEnvironment);
}

function parseProjectEnvironment(value: unknown): ProjectEnvironment {
  const record = readExactRecord(value, ["canEdit", "items", "limits"]);
  const limits = readExactRecord(record.limits, ["maxTotalBytes", "maxValueBytes", "maxVariables"]);
  const result: ProjectEnvironment = {
    canEdit: readBoolean(record, "canEdit"),
    items: readBoundedArray(record, "items", ENVIRONMENT_VARIABLE_LIMITS.maxVariables).map(parseVariable),
    limits: {
      maxVariables: readPositiveInteger(limits, "maxVariables"),
      maxValueBytes: readPositiveInteger(limits, "maxValueBytes"),
      maxTotalBytes: readPositiveInteger(limits, "maxTotalBytes")
    }
  };
  assertUniqueNames(result.items);
  return result;
}

function parseVariable(value: unknown): EnvironmentVariable {
  const record = readExactRecord(value, ["kind", "name", "updatedAt", "value"]);
  const kind = readEnum(record, "kind", ENVIRONMENT_KINDS);
  const name = readName(record);
  // A secret's value never comes back; a response carrying one is refused rather than shown.
  const plain = record.value === null ? null : readValue(record, "value");
  if (kind === "secret" && plain !== null) throw new TypeError("secret value returned");
  return { name, kind, value: plain, updatedAt: readUtcTimestamp(record, "updatedAt") };
}

function parseRuntimeEnvironment(value: unknown): RuntimeEnvironment {
  const record = readExactRecord(value, ["items"]);
  const items = readBoundedArray(record, "items", ENVIRONMENT_VARIABLE_LIMITS.maxVariables).map((item) => {
    const entry = readExactRecord(item, ["name", "secret", "value"]);
    return { name: readName(entry), value: readValue(entry, "value"), secret: readBoolean(entry, "secret") };
  });
  assertUniqueNames(items);
  return { items };
}

function readName(record: Record<string, unknown>): string {
  const name = record.name;
  if (typeof name !== "string" || environmentNameProblem(name) !== undefined) throw new TypeError("invalid name");
  return name;
}

/** Values may span lines (a PEM key, say); only NUL and oversize values are invalid. */
function readValue(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (
    typeof value !== "string" ||
    value.includes("\u0000") ||
    textEncoder.encode(value).byteLength > ENVIRONMENT_VARIABLE_LIMITS.maxValueBytes
  ) {
    throw new TypeError("invalid value");
  }
  return value;
}

function assertUniqueNames(items: readonly { readonly name: string }[]): void {
  if (new Set(items.map((item) => item.name)).size !== items.length) throw new TypeError("duplicate name");
}

function validateName(name: string): string {
  if (environmentNameProblem(name) !== undefined)
    throw new ApiConfigurationError("The environment variable name is invalid.");
  return name;
}

function validateKind(kind: EnvironmentVariableKind): EnvironmentVariableKind {
  if (!ENVIRONMENT_KINDS.includes(kind)) throw new ApiConfigurationError("The environment variable kind is invalid.");
  return kind;
}

function validateValue(value: string, kind: EnvironmentVariableKind): string {
  if (
    typeof value !== "string" ||
    value.includes("\u0000") ||
    textEncoder.encode(value).byteLength > ENVIRONMENT_VARIABLE_LIMITS.maxValueBytes ||
    (kind === "secret" && value.length === 0)
  ) {
    throw new ApiConfigurationError("The environment variable value is invalid.");
  }
  return value;
}

function projectPath({ owner, projectId }: ProjectEnvironmentInput): `/${string}` {
  if (
    typeof owner !== "object" ||
    owner === null ||
    (owner.ownerType !== "user" && owner.ownerType !== "organization")
  ) {
    throw new ApiConfigurationError("The Project owner is invalid.");
  }
  let ownerId: string;
  let project: string;
  try {
    ownerId = readUuidV7({ value: owner.ownerId }, "value");
    project = readUuidV7({ value: projectId }, "value");
  } catch {
    throw new ApiConfigurationError("The identifier is invalid.");
  }
  return `/workspaces/${owner.ownerType === "user" ? "users" : "organizations"}/${ownerId}/projects/${project}`;
}
