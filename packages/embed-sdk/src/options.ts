import { EMBED_VIEWS, normalizeProjectPath } from "./protocol.ts";
import type { EmbedView } from "./protocol.ts";

export const EMBED_THEMES = ["light", "dark"] as const;
export type EmbedTheme = (typeof EMBED_THEMES)[number];

/** How the embedded or opened Studio first looks. Every field is optional. */
export interface EmbedUrlOptions {
  /** Files to open as editor tabs; the first one is shown. */
  readonly openFile?: string | readonly string[];
  /** Editor, preview, or both side by side (default). */
  readonly view?: EmbedView;
  /** Show (true) or hide (false) the terminal panel. Left out, the Studio decides. */
  readonly terminal?: boolean;
  /** Hide the file explorer. */
  readonly hideExplorer?: boolean;
  /** Force a color theme; left out, the viewer's system setting applies. */
  readonly theme?: EmbedTheme;
  /** Show a "click to load" cover and start the project only after a click. */
  readonly clickToLoad?: boolean;
  /** The path the preview opens first, such as "/about". */
  readonly initialPath?: string;
}

/** URL options as the Studio reads them, with defaults resolved. */
export interface ParsedEmbedOptions {
  readonly files: readonly string[];
  readonly view: EmbedView;
  readonly terminal: boolean | undefined;
  readonly hideExplorer: boolean;
  readonly theme: EmbedTheme | undefined;
  readonly clickToLoad: boolean;
  readonly initialPath: string | undefined;
}

export const DEFAULT_EMBED_OPTIONS: ParsedEmbedOptions = {
  files: [],
  view: "both",
  terminal: undefined,
  hideExplorer: false,
  theme: undefined,
  clickToLoad: false,
  initialPath: undefined
};

const MAX_OPEN_FILES = 20;
const MAX_INITIAL_PATH_LENGTH = 2_048;

/** Serializes options to the query string both the embed route and the Studio route read. */
export function embedUrlSearchParams(options: EmbedUrlOptions): URLSearchParams {
  const params = new URLSearchParams();
  const files =
    options.openFile === undefined ? [] : typeof options.openFile === "string" ? [options.openFile] : options.openFile;
  const normalized = files
    .map((file) => normalizeProjectPath(file))
    .filter((file): file is string => file !== undefined);
  if (normalized.length > 0) params.set("file", normalized.join(","));
  if (options.view !== undefined && options.view !== "both") params.set("view", options.view);
  if (options.terminal !== undefined) params.set("terminal", options.terminal ? "1" : "0");
  if (options.hideExplorer === true) params.set("hideExplorer", "1");
  if (options.theme !== undefined) params.set("theme", options.theme);
  if (options.clickToLoad === true) params.set("ctl", "1");
  const initialPath = normalizeInitialPath(options.initialPath);
  if (initialPath !== undefined) params.set("initialpath", initialPath);
  return params;
}

/** Reads URL options; unknown or malformed values fall back to defaults instead of failing. */
export function parseEmbedUrlOptions(params: URLSearchParams): ParsedEmbedOptions {
  const files: string[] = [];
  for (const value of params.getAll("file")) {
    for (const part of value.split(",")) {
      const path = normalizeProjectPath(part);
      if (path !== undefined && !files.includes(path) && files.length < MAX_OPEN_FILES) files.push(path);
    }
  }
  const view = EMBED_VIEWS.find((candidate) => candidate === params.get("view")) ?? "both";
  const theme = EMBED_THEMES.find((candidate) => candidate === params.get("theme"));
  return {
    files,
    view,
    terminal: terminalOption(params),
    hideExplorer: flag(params, "hideExplorer") ?? flag(params, "hideexplorer") ?? false,
    theme,
    clickToLoad: flag(params, "ctl") ?? false,
    initialPath: normalizeInitialPath(params.get("initialpath") ?? params.get("initialPath") ?? undefined)
  };
}

function terminalOption(params: URLSearchParams): boolean | undefined {
  const hidden = flag(params, "hideTerminal") ?? flag(params, "hideterminal");
  if (hidden === true) return false;
  const value = params.get("terminal");
  if (value === null) return hidden === false ? true : undefined;
  // "dev" is the Studio's own deep link to its terminal (kept for old links).
  if (value === "dev") return true;
  return parseFlag(value);
}

function flag(params: URLSearchParams, name: string): boolean | undefined {
  const value = params.get(name);
  return value === null ? undefined : parseFlag(value);
}

function parseFlag(value: string): boolean | undefined {
  if (value === "" || value === "1" || value === "true") return true;
  if (value === "0" || value === "false") return false;
  return undefined;
}

/** A same-site path for the preview: starts with one "/", no scheme-relative "//", no controls. */
export function normalizeInitialPath(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_INITIAL_PATH_LENGTH) return undefined;
  const path = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  if (path.startsWith("//") || /[\u0000-\u001f\u007f\\]/u.test(path)) return undefined;
  return path;
}
