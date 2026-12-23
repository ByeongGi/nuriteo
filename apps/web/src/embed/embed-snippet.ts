import { embedUrl } from "@nuriteo/embed-sdk";
import type { EmbedUrlOptions, ProjectSource } from "@nuriteo/embed-sdk";

const DEFAULT_HEIGHT = 500;

export interface EmbedSnippetInput {
  readonly height?: number;
  readonly options: EmbedUrlOptions;
  readonly origin: string;
  readonly source: ProjectSource;
  readonly title: string;
}

function escapeAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** The <iframe> to paste into a page. */
export function embedIframeSnippet({
  height = DEFAULT_HEIGHT,
  options,
  origin,
  source,
  title
}: EmbedSnippetInput): string {
  const src = embedUrl(origin, source, options);
  return `<iframe src="${escapeAttribute(src)}" title="${escapeAttribute(title)}" style="width:100%;height:${height}px;border:0;border-radius:8px;overflow:hidden" allow="clipboard-read; clipboard-write; cross-origin-isolated" loading="lazy"></iframe>`;
}

/** The same embed through @nuriteo/embed-sdk, which also returns a handle to drive it. */
export function embedSdkSnippet({ height = DEFAULT_HEIGHT, options, origin, source }: EmbedSnippetInput): string {
  const settings: Record<string, unknown> = { origin: new URL(origin).origin, height };
  for (const [key, value] of Object.entries(options)) {
    const isDefault =
      value === undefined ||
      (key !== "terminal" && value === false) ||
      (key === "view" && value === "both") ||
      (Array.isArray(value) && value.length === 0);
    if (!isDefault) settings[key] = value;
  }
  return [
    'import { embedProject } from "@nuriteo/embed-sdk";',
    "",
    `const vm = await embedProject("nuriteo-embed", ${JSON.stringify(source)}, ${JSON.stringify(settings, null, 2)});`
  ].join("\n");
}
