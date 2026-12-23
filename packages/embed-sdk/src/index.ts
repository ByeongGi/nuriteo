import type { EmbedUrlOptions } from "./options.ts";
import { embedUrl, githubUrl, projectUrl } from "./sources.ts";
import type { ProjectSource } from "./sources.ts";
import { connect } from "./vm.ts";
import type { ConnectOptions, NuriteoVM } from "./vm.ts";

export { connect, EmbedChannel, NuriteoVM } from "./vm.ts";
export type { ConnectOptions } from "./vm.ts";
export { embedUrl, githubUrl, projectUrl } from "./sources.ts";
export type { ProjectSource } from "./sources.ts";
export { embedUrlSearchParams, parseEmbedUrlOptions } from "./options.ts";
export type { EmbedTheme, EmbedUrlOptions, ParsedEmbedOptions } from "./options.ts";
export { EMBED_PROTOCOL_VERSION, EmbedProtocolError } from "./protocol.ts";
export type { EmbedErrorCode, EmbedMethod, EmbedView, FsDiff, FsSnapshot } from "./protocol.ts";

export interface EmbedOptions extends EmbedUrlOptions, Omit<ConnectOptions, "origin"> {
  /** The Nuriteo instance, such as "https://nuriteo.example.com". Required: Nuriteo is self-hosted. */
  readonly origin: string;
  /** iframe height; a number means pixels. Default 500. */
  readonly height?: number | string;
  /** iframe width; a number means pixels. Default "100%". */
  readonly width?: number | string;
  /** Accessible name of the iframe. */
  readonly title?: string;
}

export interface OpenOptions extends EmbedUrlOptions {
  readonly origin: string;
  /** Window target for window.open. Default "_blank". */
  readonly target?: string;
}

/**
 * Replaces the element (or the element with that id) with an iframe showing the source, waits for
 * the embedded Studio to answer, and returns a handle to drive it.
 */
export function embedProject(
  elementOrId: HTMLElement | string,
  source: ProjectSource,
  options: EmbedOptions
): Promise<NuriteoVM> {
  return embedUrlInto(elementOrId, embedUrl(options.origin, source, options), options);
}

/** Embeds a public GitHub repository through the instance's GitHub import route. */
export function embedGithubProject(
  elementOrId: HTMLElement | string,
  repository: string,
  options: EmbedOptions
): Promise<NuriteoVM> {
  return embedUrlInto(elementOrId, githubUrl(options.origin, repository, options, true), options);
}

/** Opens the source in Nuriteo in a new tab (or the given target). */
export function openProject(source: ProjectSource, options: OpenOptions): void {
  openUrl(projectUrl(options.origin, source, options), options.target);
}

/** Opens a public GitHub repository in Nuriteo in a new tab (or the given target). */
export function openGithubProject(repository: string, options: OpenOptions): void {
  openUrl(githubUrl(options.origin, repository, options), options.target);
}

function openUrl(url: string, target = "_blank"): void {
  // noopener: the opened Studio gets no handle on this page.
  globalThis.open(url, target, "noopener");
}

async function embedUrlInto(elementOrId: HTMLElement | string, url: string, options: EmbedOptions): Promise<NuriteoVM> {
  const element = typeof elementOrId === "string" ? document.getElementById(elementOrId) : elementOrId;
  if (element === null) throw new TypeError(`no element with id ${String(elementOrId)}`);
  const frame = document.createElement("iframe");
  frame.src = url;
  frame.title = options.title ?? "Nuriteo 프로젝트";
  frame.allow = "clipboard-read; clipboard-write; cross-origin-isolated";
  frame.style.border = "0";
  frame.style.height = cssLength(options.height ?? 500);
  frame.style.width = cssLength(options.width ?? "100%");
  if (element.id.length > 0) frame.id = element.id;
  element.replaceWith(frame);
  return connect(frame, options);
}

function cssLength(value: number | string): string {
  return typeof value === "number" ? `${value}px` : value;
}
