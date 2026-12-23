import * as monaco from "monaco-editor";
import React, { useRef, useState } from "react";
import { createRoot } from "react-dom/client";

import { ProjectMonacoEditor } from "../../src/projects/_components/project-monaco-editor.tsx";
import type { EditorDiagnostic } from "../../src/projects/_components/project-monaco-editor.tsx";
import { DEFAULT_EDITOR_SETTINGS } from "../../src/projects/_utils/project-editor-settings.ts";

declare global {
  interface Window {
    __editorToolingProbe: {
      diagnostics: readonly EditorDiagnostic[];
      formatForSave: () => Promise<void>;
      monaco: typeof monaco;
      value: string;
    };
  }
}

const files: Record<string, string> = {
  ".prettierrc": `{ "semi": false, "singleQuote": true }`,
  "eslint.config.js": `export default [{ rules: { "no-var": "error" } }];`,
  "package.json": `{ "name": "editor-tooling", "type": "module" }`,
  "src/App.jsx": `var greeting = "hello";\nexport function App() {\n  debugger;\n  return <p>{greeting}</p>;\n}\n`
};
const workspaceFiles = Object.keys(files).map((path) => ({
  kind: "text" as const,
  name: path.split("/").at(-1) ?? path,
  path,
  sizeBytes: files[path]?.length ?? 0
}));

function Fixture() {
  const [value, setValue] = useState(files["src/App.jsx"] ?? "");
  const saveFormatterRef = useRef<(() => Promise<void>) | undefined>(undefined);
  window.__editorToolingProbe.formatForSave = async () => {
    await saveFormatterRef.current?.();
  };
  return (
    <div style={{ height: 480, width: 900 }}>
      <ProjectMonacoEditor
        editorSettings={{ ...DEFAULT_EDITOR_SETTINGS, formatOnSave: true }}
        path="src/App.jsx"
        projectKey="test:editor-tooling"
        readOnly={false}
        readWorkspaceText={(path) => files[path] ?? ""}
        saveFormatterRef={saveFormatterRef}
        themePreference="stackblitz-light"
        value={value}
        workspaceFiles={workspaceFiles}
        onChange={(next) => {
          window.__editorToolingProbe.value = next;
          setValue(next);
        }}
        onDiagnosticsChange={(diagnostics) => {
          window.__editorToolingProbe.diagnostics = diagnostics;
        }}
      />
    </div>
  );
}

window.__editorToolingProbe = {
  diagnostics: [],
  formatForSave: async () => undefined,
  monaco,
  value: files["src/App.jsx"] ?? ""
};
const root = document.getElementById("root");
if (root) createRoot(root).render(<Fixture />);
