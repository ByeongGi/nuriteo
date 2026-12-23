import { mutationOptions } from "../browser-mutation.ts";
import type { BrowserMutationOptions } from "../browser-mutation.ts";
import { validatedResult } from "../domain.ts";
import type { ApiResult, DomainRequestOptions } from "../domain.ts";
import { ApiConfigurationError } from "../errors.ts";
import type { ProjectOwner } from "../projects/projects.ts";
import type { ApiClient } from "../types.ts";
import {
  readBoolean,
  readBoundedString,
  readEnum,
  readExactRecord,
  readNullableUtcTimestamp,
  readPositiveInteger
} from "../validation.ts";

const AI_PROVIDERS = ["anthropic", "openai_compatible"] as const;
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SETTINGS_FIELDS = [
  "apiKeyUpdatedAt",
  "baseUrl",
  "configVersion",
  "enabled",
  "hasApiKey",
  "inlineCompletionEnabled",
  "maxOutputTokens",
  "model",
  "provider",
  "requestsPerHour",
  "tokensPerDay",
  "usageLast24h"
] as const;

export const AI_LIMITS = {
  maxApiKeyBytes: 4_096,
  maxAttachments: 20,
  maxBaseUrlBytes: 2_048,
  maxCompletionPrefixBytes: 16 * 1024,
  maxCompletionSuffixBytes: 8 * 1024,
  maxFileTreePaths: 5_000,
  maxMessageBytes: 64 * 1024,
  maxMessages: 40,
  maxModelBytes: 200,
  maxPathBytes: 1_024,
  maxRequestBytes: 512 * 1024
} as const;

export type AiProvider = (typeof AI_PROVIDERS)[number];

export interface AiUsageSummary {
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface AiSettings {
  readonly enabled: boolean;
  readonly provider: AiProvider;
  readonly baseUrl: string | null;
  readonly model: string;
  readonly maxOutputTokens: number;
  readonly requestsPerHour: number;
  readonly tokensPerDay: number;
  readonly inlineCompletionEnabled: boolean;
  readonly hasApiKey: boolean;
  readonly apiKeyUpdatedAt: string | null;
  readonly configVersion: number;
  readonly usageLast24h: AiUsageSummary;
}

export interface AiSettingsUpdate {
  readonly enabled: boolean;
  readonly provider: AiProvider;
  readonly baseUrl: string | null;
  readonly model: string;
  readonly maxOutputTokens: number;
  readonly requestsPerHour: number;
  readonly tokensPerDay: number;
  readonly inlineCompletionEnabled: boolean;
  /** Omit to keep the stored key. */
  readonly apiKey?: string;
  readonly clearApiKey?: boolean;
}

export interface AiStatus {
  readonly enabled: boolean;
  readonly inlineCompletionEnabled: boolean;
  readonly model: string | null;
  readonly requestsPerHour: number;
  readonly tokensPerDay: number;
  readonly usage: {
    readonly requestsLastHour: number;
    readonly tokensToday: number;
  };
}

export interface AiCompletionInput {
  readonly owner: ProjectOwner;
  readonly projectId: string;
  readonly path: string;
  readonly language?: string;
  readonly prefix: string;
  readonly suffix: string;
}

export async function getAiSettings(
  client: ApiClient,
  options: DomainRequestOptions = {}
): Promise<ApiResult<AiSettings>> {
  return validatedResult(await client.get<unknown>("/admin/ai-settings", options), parseAiSettings);
}

export async function updateAiSettings(
  client: ApiClient,
  version: number,
  input: AiSettingsUpdate,
  options: BrowserMutationOptions
): Promise<ApiResult<AiSettings>> {
  const body = validateSettingsUpdate(input);
  return validatedResult(
    await client.put<unknown, AiSettingsUpdate>(
      "/admin/ai-settings",
      body,
      mutationOptions(options, aiSettingsEtag(version))
    ),
    parseAiSettings
  );
}

export async function getAiStatus(client: ApiClient, options: DomainRequestOptions = {}): Promise<ApiResult<AiStatus>> {
  return validatedResult(await client.get<unknown>("/ai/status", options), parseAiStatus);
}

export async function requestAiCompletion(
  client: ApiClient,
  input: AiCompletionInput,
  options: BrowserMutationOptions
): Promise<ApiResult<{ readonly completion: string }>> {
  if (
    !withinBytes(input.prefix, AI_LIMITS.maxCompletionPrefixBytes) ||
    !withinBytes(input.suffix, AI_LIMITS.maxCompletionSuffixBytes) ||
    !withinBytes(input.path, AI_LIMITS.maxPathBytes) ||
    input.path.length === 0
  ) {
    throw new ApiConfigurationError("The completion request is invalid.");
  }
  const body = {
    path: input.path,
    prefix: input.prefix,
    suffix: input.suffix,
    ...(input.language === undefined ? {} : { language: input.language })
  };
  return validatedResult(
    await client.post<unknown, typeof body>(
      `${aiProjectPath(input.owner, input.projectId)}/completions`,
      body,
      mutationOptions(options)
    ),
    (value) => {
      const record = readExactRecord(value, ["completion"]);
      if (typeof record.completion !== "string" || !withinBytes(record.completion, 64 * 1024)) {
        throw new TypeError("invalid completion");
      }
      return { completion: record.completion };
    }
  );
}

/** Path below `/api/v1` for the Project's AI routes. */
export function aiProjectPath(owner: ProjectOwner, projectId: string): `/${string}` {
  if (
    (owner.ownerType !== "user" && owner.ownerType !== "organization") ||
    !UUID_V7.test(owner.ownerId) ||
    !UUID_V7.test(projectId)
  ) {
    throw new ApiConfigurationError("The Project reference is invalid.");
  }
  const ownerSegment = owner.ownerType === "user" ? "users" : "organizations";
  return `/workspaces/${ownerSegment}/${owner.ownerId}/projects/${projectId}/ai`;
}

export function parseAiSettings(value: unknown): AiSettings {
  const record = readExactRecord(value, SETTINGS_FIELDS);
  return {
    enabled: readBoolean(record, "enabled"),
    provider: readEnum(record, "provider", AI_PROVIDERS),
    baseUrl: record.baseUrl === null ? null : readBoundedString(record, "baseUrl", AI_LIMITS.maxBaseUrlBytes),
    model: readBoundedString(record, "model", AI_LIMITS.maxModelBytes, { allowEmpty: true }),
    maxOutputTokens: readPositiveInteger(record, "maxOutputTokens"),
    requestsPerHour: readPositiveInteger(record, "requestsPerHour"),
    tokensPerDay: readPositiveInteger(record, "tokensPerDay"),
    inlineCompletionEnabled: readBoolean(record, "inlineCompletionEnabled"),
    hasApiKey: readBoolean(record, "hasApiKey"),
    apiKeyUpdatedAt: readNullableUtcTimestamp(record, "apiKeyUpdatedAt"),
    configVersion: readPositiveInteger(record, "configVersion"),
    usageLast24h: parseUsageSummary(record.usageLast24h)
  };
}

export function parseAiStatus(value: unknown): AiStatus {
  const record = readExactRecord(value, [
    "enabled",
    "inlineCompletionEnabled",
    "model",
    "requestsPerHour",
    "tokensPerDay",
    "usage"
  ]);
  const usage = readExactRecord(record.usage, ["requestsLastHour", "tokensToday"]);
  return {
    enabled: readBoolean(record, "enabled"),
    inlineCompletionEnabled: readBoolean(record, "inlineCompletionEnabled"),
    model: record.model === null ? null : readBoundedString(record, "model", AI_LIMITS.maxModelBytes),
    requestsPerHour: readPositiveInteger(record, "requestsPerHour"),
    tokensPerDay: readPositiveInteger(record, "tokensPerDay"),
    usage: {
      requestsLastHour: readNonNegativeInteger(usage, "requestsLastHour"),
      tokensToday: readNonNegativeInteger(usage, "tokensToday")
    }
  };
}

export function readNonNegativeInteger(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new TypeError("invalid integer");
  }
  return value as number;
}

function parseUsageSummary(value: unknown): AiUsageSummary {
  const record = readExactRecord(value, ["inputTokens", "outputTokens", "requests"]);
  return {
    requests: readNonNegativeInteger(record, "requests"),
    inputTokens: readNonNegativeInteger(record, "inputTokens"),
    outputTokens: readNonNegativeInteger(record, "outputTokens")
  };
}

function validateSettingsUpdate(input: AiSettingsUpdate): AiSettingsUpdate {
  const invalid =
    !AI_PROVIDERS.includes(input.provider) ||
    typeof input.enabled !== "boolean" ||
    typeof input.inlineCompletionEnabled !== "boolean" ||
    !withinBytes(input.model, AI_LIMITS.maxModelBytes) ||
    (input.baseUrl !== null && !withinBytes(input.baseUrl, AI_LIMITS.maxBaseUrlBytes)) ||
    ![input.maxOutputTokens, input.requestsPerHour, input.tokensPerDay].every(
      (value) => Number.isSafeInteger(value) && value > 0
    ) ||
    (input.apiKey !== undefined &&
      (input.apiKey.length === 0 || !withinBytes(input.apiKey, AI_LIMITS.maxApiKeyBytes))) ||
    (input.apiKey !== undefined && input.clearApiKey === true);
  if (invalid) throw new ApiConfigurationError("The AI settings are invalid.");
  return {
    enabled: input.enabled,
    provider: input.provider,
    baseUrl: input.baseUrl,
    model: input.model,
    maxOutputTokens: input.maxOutputTokens,
    requestsPerHour: input.requestsPerHour,
    tokensPerDay: input.tokensPerDay,
    inlineCompletionEnabled: input.inlineCompletionEnabled,
    ...(input.apiKey === undefined ? {} : { apiKey: input.apiKey }),
    ...(input.clearApiKey === true ? { clearApiKey: true } : {})
  };
}

function aiSettingsEtag(version: number): Headers {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new ApiConfigurationError("The AI settings version is invalid.");
  }
  return new Headers({ "if-match": `"ai-settings-v${version}"` });
}

function withinBytes(value: string, maximum: number): boolean {
  return typeof value === "string" && new TextEncoder().encode(value).byteLength <= maximum;
}
