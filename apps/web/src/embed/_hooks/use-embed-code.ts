"use client";

import type { Messages } from "#src/i18n/messages/index.ts";

type EmbedDialogKey = keyof Messages["embed"]["dialog"];

import type { EmbedUrlOptions, EmbedView, ProjectSource } from "@nuriteo/embed-sdk";
import { useState } from "react";

import { embedIframeSnippet, embedSdkSnippet } from "#src/embed/embed-snippet.ts";

/** Labels are keys of `embed.dialog`; the dialog resolves them. */
export const EMBED_VIEW_OPTIONS: readonly { readonly label: EmbedDialogKey; readonly value: EmbedView }[] = [
  { label: "viewBoth", value: "both" },
  { label: "viewEditor", value: "editor" },
  { label: "viewPreview", value: "preview" }
];

type EmbedThemeChoice = "system" | "light" | "dark";

export const EMBED_THEME_OPTIONS: readonly { readonly label: EmbedDialogKey; readonly value: EmbedThemeChoice }[] = [
  { label: "themeSystem", value: "system" },
  { label: "themeLight", value: "light" },
  { label: "themeDark", value: "dark" }
];

/** The embed dialog's choices and the code they produce. */
export function useEmbedCode(source: ProjectSource, title: string) {
  const [view, setView] = useState<EmbedView>("both");
  const [files, setFiles] = useState("");
  const [theme, setTheme] = useState<EmbedThemeChoice>("system");
  const [initialPath, setInitialPath] = useState("");
  const [terminal, setTerminal] = useState(false);
  const [hideExplorer, setHideExplorer] = useState(false);
  const [clickToLoad, setClickToLoad] = useState(false);
  const [copyResult, setCopyResult] = useState<"copied" | "failed">();

  const options: EmbedUrlOptions = {
    openFile: files
      .split(",")
      .map((file) => file.trim())
      .filter((file) => file.length > 0),
    view,
    terminal,
    hideExplorer,
    clickToLoad,
    ...(theme === "system" ? {} : { theme }),
    ...(initialPath.trim().length === 0 ? {} : { initialPath: initialPath.trim() })
  };
  const input = { options, origin: globalThis.location?.origin ?? "http://localhost", source, title };
  const iframe = embedIframeSnippet(input);

  async function copyIframe(): Promise<void> {
    try {
      await navigator.clipboard.writeText(iframe);
      setCopyResult("copied");
    } catch {
      setCopyResult("failed");
    }
  }

  return {
    clickToLoad,
    copyIframe,
    copyResult,
    files,
    hideExplorer,
    iframe,
    initialPath,
    sdk: embedSdkSnippet(input),
    setClickToLoad,
    setFiles,
    setHideExplorer,
    setInitialPath,
    setTerminal,
    setTheme,
    setView,
    terminal,
    theme,
    view
  };
}
