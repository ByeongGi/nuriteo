import { embedUrlSearchParams } from "./options.ts";
import type { EmbedUrlOptions } from "./options.ts";

/** What to show: a published example, a read-only share link, or a project the viewer can read. */
export type ProjectSource =
  | { readonly example: string; readonly version?: number }
  | { readonly share: string }
  | { readonly workspaceId: string; readonly projectId: string };

const SEGMENT = /^[A-Za-z0-9_-]{1,200}$/u;
const GITHUB_NAME = /^[A-Za-z0-9_.-]{1,100}$/u;

/** The origin of a Nuriteo instance, such as "https://nuriteo.example.com". */
export function nuriteoOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError("origin must be the URL of a Nuriteo instance, such as https://nuriteo.example.com");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new TypeError("origin must use http or https");
  return url.origin;
}

function segment(value: string, name: string): string {
  if (!SEGMENT.test(value)) throw new TypeError(`${name} is not a valid identifier`);
  return encodeURIComponent(value);
}

function sourcePath(source: ProjectSource, embed: boolean): string {
  const prefix = embed ? "/embed" : "";
  if ("example" in source) {
    const base = `${prefix}/examples/${segment(source.example, "example")}`;
    if (source.version === undefined) return base;
    if (!Number.isSafeInteger(source.version) || source.version < 1)
      throw new TypeError("version must be a positive integer");
    return `${base}/versions/${source.version}`;
  }
  if ("share" in source) return `${prefix}/share/${segment(source.share, "share")}`;
  const project = `${prefix}/workspaces/${segment(source.workspaceId, "workspaceId")}/projects/${segment(source.projectId, "projectId")}`;
  return embed ? project : `${project}/studio`;
}

function withQuery(origin: string, path: string, options: EmbedUrlOptions): string {
  const query = embedUrlSearchParams(options).toString();
  return `${nuriteoOrigin(origin)}${path}${query.length > 0 ? `?${query}` : ""}`;
}

/** The URL an iframe loads to embed the source. */
export function embedUrl(origin: string, source: ProjectSource, options: EmbedUrlOptions = {}): string {
  return withQuery(origin, sourcePath(source, true), options);
}

/** The full Studio (or example page) URL for the source. */
export function projectUrl(origin: string, source: ProjectSource, options: EmbedUrlOptions = {}): string {
  return withQuery(origin, sourcePath(source, false), options);
}

/** "owner/repo" → the instance's GitHub import route, embedded or not. */
export function githubUrl(origin: string, repository: string, options: EmbedUrlOptions = {}, embed = false): string {
  const [owner, repo, ...rest] = repository
    .replace(/^https:\/\/github\.com\//u, "")
    .replace(/\.git$/u, "")
    .split("/");
  if (
    owner === undefined ||
    repo === undefined ||
    rest.some((part) => part.length > 0) ||
    !GITHUB_NAME.test(owner) ||
    !GITHUB_NAME.test(repo)
  ) {
    throw new TypeError("repository must look like owner/repo");
  }
  return withQuery(
    origin,
    `${embed ? "/embed" : ""}/github/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
    options
  );
}
