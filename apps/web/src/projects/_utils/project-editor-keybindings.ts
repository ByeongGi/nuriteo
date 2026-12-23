/**
 * Vim and Emacs key bindings for a Monaco editor, loaded only when chosen: monaco-vim (with its
 * mode line and `:` command input in `statusNode`) and monaco-emacs (the pending key chord there).
 */
import type * as Monaco from "monaco-editor";

import type { EditorKeybindings } from "@/projects/_utils/project-editor-settings.ts";

export async function attachEditorKeybindings(
  editor: Monaco.editor.IStandaloneCodeEditor,
  mode: EditorKeybindings,
  statusNode: HTMLElement
): Promise<Monaco.IDisposable> {
  if (mode === "vim") {
    const { initVimMode } = await import("monaco-vim");
    const vim = initVimMode(editor, statusNode);
    return { dispose: () => vim.dispose() };
  }
  if (mode === "emacs") {
    const { EmacsExtension } = await import("monaco-emacs");
    const emacs = new EmacsExtension(editor);
    const keys = emacs.onDidChangeKey((key) => {
      statusNode.textContent = key;
    });
    emacs.start();
    return {
      dispose: () => {
        keys.dispose();
        emacs.dispose();
        statusNode.textContent = "";
      }
    };
  }
  return { dispose: () => undefined };
}
