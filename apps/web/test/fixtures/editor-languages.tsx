import * as monaco from "monaco-editor";
import React, { useState } from "react";
import { createRoot } from "react-dom/client";

import { ProjectMonacoEditor } from "../../src/projects/_components/project-monaco-editor.tsx";
import type { EditorDiagnostic } from "../../src/projects/_components/project-monaco-editor.tsx";
import { DEFAULT_EDITOR_SETTINGS } from "../../src/projects/_utils/project-editor-settings.ts";
import type { EditorKeybindings } from "../../src/projects/_utils/project-editor-settings.ts";

declare global {
  interface Window {
    __editorLanguagesProbe: {
      diagnostics: readonly EditorDiagnostic[];
      monaco: typeof monaco;
      open: (path: string) => void;
      setKeybindings: (mode: EditorKeybindings) => void;
      value: string;
    };
  }
}

const files: Record<string, string> = {
  ".github/workflows/ci.yml": "name: CI\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    stepz: []\n",
  "package.json": '{\n  "name": 1,\n  "version": "1.0.0"\n}\n',
  "src/App.vue":
    '<template>\n  <p>{{ message }}</p>\n</template>\n<script setup lang="ts">\nconst message: string = "hi";\n</script>\n<style scoped>\np { color: red; }\n</style>\n',
  "src/notes.txt": "first line\nsecond line\n",
  "src/styles.css": ".title {\n  colr: red;\n  color: #ff0000;\n}\n"
};

function Fixture() {
  const [path, setPath] = useState("src/styles.css");
  const [keybindings, setKeybindings] = useState<EditorKeybindings>("default");
  const [value, setValue] = useState(files[path] ?? "");
  window.__editorLanguagesProbe.open = (next) => {
    window.__editorLanguagesProbe.diagnostics = [];
    window.__editorLanguagesProbe.value = files[next] ?? "";
    setPath(next);
    setValue(files[next] ?? "");
  };
  window.__editorLanguagesProbe.setKeybindings = setKeybindings;
  return (
    <div style={{ height: 480, width: 900 }}>
      <ProjectMonacoEditor
        editorSettings={{ ...DEFAULT_EDITOR_SETTINGS, keybindings }}
        path={path}
        projectKey="test:editor-languages"
        readOnly={false}
        themePreference="stackblitz-light"
        value={value}
        onChange={(next) => {
          files[path] = next;
          window.__editorLanguagesProbe.value = next;
          setValue(next);
        }}
        onDiagnosticsChange={(diagnostics) => {
          window.__editorLanguagesProbe.diagnostics = diagnostics;
        }}
      />
    </div>
  );
}

window.__editorLanguagesProbe = {
  diagnostics: [],
  monaco,
  open: () => undefined,
  setKeybindings: () => undefined,
  value: files["src/styles.css"] ?? ""
};
const root = document.getElementById("root");
if (root) createRoot(root).render(<Fixture />);
