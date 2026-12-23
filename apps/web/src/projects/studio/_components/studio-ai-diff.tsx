"use client";

import { DiffEditor, loader } from "@monaco-editor/react";
import * as monaco from "monaco-editor";

import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { editorLanguageForPath } from "@/projects/_utils/project-editor-language.ts";
import type { EditorThemePreference } from "@/projects/_utils/project-editor-theme.ts";
import { defineProjectMonacoThemes, resolveProjectMonacoTheme } from "@/projects/_utils/project-monaco-theme.ts";

loader.config({ monaco });
defineProjectMonacoThemes(monaco);

interface Props {
  readonly after: string;
  readonly before: string;
  readonly path: string;
  readonly themePreference: EditorThemePreference;
}

/** Read-only inline diff of one proposed edit; it never touches the workspace models. */
export function StudioAiDiff({ after, before, path, themePreference }: Props) {
  const preparing = useMessages().ai.panel.preparingDiff;
  return (
    <div className="h-60 min-w-0 overflow-hidden rounded-sm border border-border">
      <DiffEditor
        height="100%"
        language={editorLanguageForPath(path)}
        loading={
          <div className="grid h-full place-items-center text-xs text-muted-foreground" role="status">
            {preparing}
          </div>
        }
        modified={after}
        original={before}
        options={{
          automaticLayout: true,
          fontFamily: "var(--n-font-family-mono)",
          fontSize: 12,
          minimap: { enabled: false },
          originalEditable: false,
          readOnly: true,
          renderOverviewRuler: false,
          renderSideBySide: false,
          scrollBeyondLastLine: false,
          wordWrap: "on"
        }}
        theme={resolveProjectMonacoTheme(themePreference)}
      />
    </div>
  );
}
