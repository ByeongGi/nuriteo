"use client";

import { DiffEditor } from "@monaco-editor/react";
import { useEffect, useState } from "react";

// Configures the bundled Monaco loader, workers and themes before the diff editor mounts.
import "@/projects/_components/project-monaco-editor.tsx";
import { editorLanguageForPath } from "@/projects/_utils/project-editor-language.ts";
import {
  EDITOR_THEME_CHANGE_EVENT,
  parseEditorThemePreference,
  readEditorThemePreference
} from "@/projects/_utils/project-editor-theme.ts";
import { resolveProjectMonacoTheme } from "@/projects/_utils/project-monaco-theme.ts";
import type { DiffLayout } from "@/projects/_utils/project-changes.ts";

interface Props {
  readonly layout: DiffLayout;
  readonly modified: string;
  readonly original: string;
  readonly path: string;
}

/** Read-only Monaco diff of one file; the left side is the base, the right side the newer tree. */
export function ProjectDiffEditor({ layout, modified, original, path }: Props) {
  const [theme, setTheme] = useState(() => resolveProjectMonacoTheme(readEditorThemePreference()));

  useEffect(() => {
    const applyTheme = (event: Event) => {
      const requested = event instanceof CustomEvent && typeof event.detail === "string" ? event.detail : undefined;
      setTheme(
        resolveProjectMonacoTheme(
          event instanceof CustomEvent ? parseEditorThemePreference(requested) : readEditorThemePreference()
        )
      );
    };
    globalThis.addEventListener(EDITOR_THEME_CHANGE_EVENT, applyTheme);
    return () => globalThis.removeEventListener(EDITOR_THEME_CHANGE_EVENT, applyTheme);
  }, []);

  return (
    <div
      className="h-[28rem] min-h-64 overflow-hidden rounded-md border border-muted-border"
      data-testid="project-diff-editor"
    >
      <DiffEditor
        language={editorLanguageForPath(path)}
        modified={modified}
        options={{
          automaticLayout: true,
          minimap: { enabled: false },
          originalEditable: false,
          readOnly: true,
          renderSideBySide: layout === "side-by-side",
          scrollBeyondLastLine: false,
          useInlineViewWhenSpaceIsLimited: true
        }}
        original={original}
        theme={theme}
      />
    </div>
  );
}
