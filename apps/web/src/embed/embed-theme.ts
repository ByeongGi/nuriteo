import { parseEmbedUrlOptions } from "@nuriteo/embed-sdk/options";

import type { ThemeMode } from "#src/lib/theme.ts";

/** The theme an /embed/ URL asks for (?theme=light|dark), from the request path middleware records. */
export function embedThemeMode(requestPath: string | null): ThemeMode | undefined {
  if (requestPath === null || !requestPath.startsWith("/embed/")) return undefined;
  const query = requestPath.indexOf("?");
  if (query < 0) return undefined;
  return parseEmbedUrlOptions(new URLSearchParams(requestPath.slice(query + 1))).theme;
}
