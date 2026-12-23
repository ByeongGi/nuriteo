import assert from "node:assert/strict";

import { commandForShortcut, studioCommands } from "../../src/projects/studio/_hooks/studio-commands.ts";
import { DEFAULT_EDITOR_SETTINGS } from "../../src/projects/_utils/project-editor-settings.ts";
import { DEFAULT_PREVIEW_VIEWPORT } from "../../src/projects/studio/_utils/preview-viewport.ts";
import {
  EDITOR_SHORTCUTS,
  STUDIO_SHORTCUTS,
  detectKeyPlatform,
  formatChord,
  matchStudioShortcut,
  matchesChord,
  shortcutLabel,
  type ShortcutKeyEvent,
  type StudioShortcutId
} from "../../src/projects/studio/_utils/studio-shortcuts.ts";
import type { StudioShellSession } from "../../src/projects/studio/_utils/studio-shell-session.ts";

function key(value: string, modifiers: Partial<Omit<ShortcutKeyEvent, "key">> = {}): ShortcutKeyEvent {
  return { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...modifiers, key: value };
}

const outside = { inText: false, platform: "mac" } as const;
const inEditor = { inText: true, platform: "mac" } as const;

// One registry: ids are unique across Studio and editor shortcuts, and every one has keys on both platforms.
const ids = [...STUDIO_SHORTCUTS, ...EDITOR_SHORTCUTS].map((shortcut) => shortcut.id);
assert.equal(new Set(ids).size, ids.length, "shortcut ids must be unique");
for (const shortcut of [...STUDIO_SHORTCUTS, ...EDITOR_SHORTCUTS]) {
  assert.ok(
    shortcut.keys.mac.length > 0 && shortcut.keys.other.length > 0,
    `${shortcut.id} needs keys on every platform`
  );
}

// No two Studio shortcuts share a chord, and none takes a key Monaco owns while it has focus.
const studioChords = STUDIO_SHORTCUTS.flatMap((shortcut) =>
  shortcut.keys.mac.map((chord) => formatChord(chord, "mac"))
);
assert.equal(new Set(studioChords).size, studioChords.length, "Studio shortcuts must not collide");
const editorChords = new Set(
  EDITOR_SHORTCUTS.flatMap((shortcut) => shortcut.keys.mac.map((chord) => formatChord(chord, "mac")))
);
for (const shortcut of STUDIO_SHORTCUTS) {
  for (const chord of shortcut.keys.mac) {
    if (editorChords.has(formatChord(chord, "mac")))
      assert.equal(chord.outsideText, true, `${shortcut.id} shadows an editor key inside the editor`);
  }
}
assert.ok(!studioChords.includes("⌘K"), "⌘K stays with navigation and Monaco's chords");
assert.ok(!studioChords.includes("F1"), "F1 stays with Monaco's own palette");

// Labels per platform.
assert.equal(formatChord({ key: "p", mod: true, shift: true }, "mac"), "⇧⌘P");
assert.equal(formatChord({ key: "p", mod: true, shift: true }, "other"), "Ctrl+Shift+P");
assert.equal(formatChord({ ctrl: true, key: "`" }, "mac"), "⌃`");
assert.equal(formatChord({ ctrl: true, key: "`" }, "other"), "Ctrl+`");
assert.equal(
  formatChord({ alt: true, key: "ArrowDown", shift: true }, "other"),
  "Ctrl+Shift+Alt+↓".replace("Ctrl+", "")
);
assert.equal(shortcutLabel("quickOpen", "mac"), "⌘P");
assert.equal(shortcutLabel("quickOpen", "other"), "Ctrl+P");
assert.equal(shortcutLabel("replace", "mac"), "⌥⌘F");
assert.equal(shortcutLabel("replace", "other"), "Ctrl+H");
assert.equal(detectKeyPlatform("MacIntel"), "mac");
assert.equal(detectKeyPlatform("Win32"), "other");
assert.equal(detectKeyPlatform("Linux x86_64"), "other");

// Matching: ⌘ or Ctrl is the command key, Shift and Alt must match exactly.
assert.equal(matchStudioShortcut(key("p", { metaKey: true }), outside), "quickOpen");
assert.equal(matchStudioShortcut(key("p", { ctrlKey: true }), { inText: false, platform: "other" }), "quickOpen");
assert.equal(matchStudioShortcut(key("P", { metaKey: true, shiftKey: true }), outside), "commandPalette");
assert.equal(
  matchStudioShortcut(key("P", { metaKey: true, shiftKey: true }), inEditor),
  "commandPalette",
  "the palette opens from inside the editor too"
);
assert.equal(matchStudioShortcut(key("p", { altKey: true, metaKey: true }), outside), undefined);
assert.equal(matchStudioShortcut(key("p"), outside), undefined);
assert.equal(matchStudioShortcut(key("s", { ctrlKey: true }), outside), "saveToServer", "Ctrl+S still saves on a Mac");
assert.equal(matchStudioShortcut(key("\\", { metaKey: true }), outside), "toggleSplit");
assert.equal(matchStudioShortcut(key("`", { ctrlKey: true }), inEditor), "toggleTerminal");
assert.equal(
  matchStudioShortcut(key("`", { metaKey: true }), outside),
  undefined,
  "⌘` is the OS window switcher, not the terminal"
);
assert.equal(matchStudioShortcut(key("e", { metaKey: true, shiftKey: true }), outside), "showExplorer");
assert.equal(matchStudioShortcut(key("f", { metaKey: true }), outside), undefined, "⌘F is the editor's find");
// "?" needs Shift to type, and only counts outside text.
assert.equal(matchStudioShortcut(key("?", { shiftKey: true }), outside), "shortcuts");
assert.equal(matchStudioShortcut(key("?", { shiftKey: true }), inEditor), undefined);
assert.equal(matchStudioShortcut(key("/", { metaKey: true }), outside), "shortcuts");
assert.equal(matchStudioShortcut(key("/", { metaKey: true }), inEditor), undefined, "⌘/ comments a line in the editor");
assert.equal(matchesChord(key("?", { metaKey: true, shiftKey: true }), { key: "?" }), false);

// Every Studio shortcut runs a palette command, so a key and its palette entry do the same thing.
const calls: string[] = [];
const base: Record<string, unknown> = {
  canWriteLocalDraft: true,
  editorSettings: DEFAULT_EDITOR_SETTINGS,
  hasIsolatedPreview: false,
  isEditorSplit: false,
  isFocusMode: false,
  isPreviewOpen: true,
  isRunningPreview: false,
  isSidebarOpen: true,
  isTerminalOpen: false,
  kernelPreview: undefined,
  openPaths: ["src/App.tsx"],
  previewViewport: DEFAULT_PREVIEW_VIEWPORT,
  projectEtag: "etag",
  runtime: { ports: [{ label: "dev", port: 5173, status: "running" }] },
  selectedPath: "src/App.tsx",
  terminal: { clear: () => calls.push("terminal.clear"), create: () => calls.push("terminal.create") }
};
const session = new Proxy(base, {
  get(target, property: string) {
    if (property in target) return target[property];
    return (...args: unknown[]) => {
      calls.push(property);
      return args;
    };
  }
}) as unknown as StudioShellSession;
const commands = studioCommands(session, [{ href: "/workspaces/w", label: "프로젝트 목록" }]);
const commandIds = commands.map((command) => command.id);
assert.equal(new Set(commandIds).size, commandIds.length, "command ids must be unique");
const handled: readonly StudioShortcutId[] = [
  "saveToServer",
  "toggleSidebar",
  "showExplorer",
  "showSearch",
  "togglePreview",
  "toggleTerminal",
  "toggleSplit",
  "shortcuts",
  "quickOpen"
];
for (const shortcut of handled)
  assert.ok(commandForShortcut(commands, shortcut), `${shortcut} needs a palette command`);
commandForShortcut(commands, "toggleSidebar")?.run();
assert.ok(calls.includes("setIsSidebarOpen"));
commandForShortcut(commands, "saveToServer")?.run();
assert.ok(calls.includes("saveToServer"));
assert.ok(commandIds.includes("run.stop.5173"), "each running dev server port gets a stop command");
assert.ok(commandIds.includes("viewport.mobile"));
assert.equal(
  commands.find((command) => command.id === "navigate.0")?.kind,
  "link",
  "navigation stays a link for the unsaved-changes guard"
);
const readOnlyBase: Record<string, unknown> = { ...base, canWriteLocalDraft: false };
const readOnly = studioCommands(
  new Proxy(readOnlyBase, {
    get: (target, property: string) => (property in target ? target[property] : () => undefined)
  }) as unknown as StudioShellSession
);
assert.ok(
  readOnly.find((command) => command.id === "file.saveServer")?.disabledReason,
  "a read-only Studio cannot save"
);
assert.equal(readOnly.find((command) => command.id === "view.preview")?.disabledReason, undefined);

console.log("studio shortcuts come from one registry and run palette commands");
