export type KeyPlatform = "mac" | "other";

/**
 * One key combination. `mod` is ⌘ on macOS and Ctrl elsewhere; `ctrl` is the Control key on
 * every platform (Ctrl+` opens the terminal on a Mac too).
 */
export interface KeyChord {
  readonly alt?: boolean;
  readonly ctrl?: boolean;
  /** `event.key`, compared case-insensitively ("p", "\\", "`", "ArrowDown", "F1"). */
  readonly key: string;
  readonly mod?: boolean;
  readonly shift?: boolean;
  /** Only outside text fields and the code editor, where the key would type or mean something else. */
  readonly outsideText?: boolean;
}

export type StudioShortcutGroup = "일반" | "파일" | "보기" | "편집기";

/** Shortcuts the Studio handles itself. */
export type StudioShortcutId =
  | "commandPalette"
  | "quickOpen"
  | "shortcuts"
  | "saveToServer"
  | "toggleSidebar"
  | "showExplorer"
  | "showSearch"
  | "togglePreview"
  | "toggleTerminal"
  | "toggleSplit";

/** Shortcuts the code editor (Monaco) handles while it has focus; listed so people can find them. */
export type EditorShortcutId =
  | "editorCommands"
  | "formatDocument"
  | "find"
  | "replace"
  | "toggleComment"
  | "undo"
  | "redo"
  | "addNextOccurrence"
  | "moveLine"
  | "copyLine"
  | "goToDefinition"
  | "renameSymbol";

export interface ShortcutDefinition<Id extends string> {
  readonly group: StudioShortcutGroup;
  readonly id: Id;
  /** The chords per platform; the first is the one shown on buttons. */
  readonly keys: Readonly<Record<KeyPlatform, readonly KeyChord[]>>;
  readonly label: string;
}

function everywhere(...keys: KeyChord[]): Readonly<Record<KeyPlatform, readonly KeyChord[]>> {
  return { mac: keys, other: keys };
}

export const STUDIO_SHORTCUTS: readonly ShortcutDefinition<StudioShortcutId>[] = [
  { group: "일반", id: "commandPalette", keys: everywhere({ key: "p", mod: true, shift: true }), label: "명령 팔레트" },
  { group: "일반", id: "quickOpen", keys: everywhere({ key: "p", mod: true }), label: "파일 빨리 열기" },
  { group: "일반", id: "shortcuts", keys: everywhere({ key: "?", outsideText: true }, { key: "/", mod: true, outsideText: true }), label: "키보드 단축키" },
  { group: "파일", id: "saveToServer", keys: everywhere({ key: "s", mod: true }), label: "서버에 저장" },
  { group: "보기", id: "toggleSidebar", keys: everywhere({ key: "b", mod: true }), label: "파일 패널 열기·닫기" },
  { group: "보기", id: "showExplorer", keys: everywhere({ key: "e", mod: true, shift: true }), label: "프로젝트 파일 보기" },
  { group: "보기", id: "showSearch", keys: everywhere({ key: "f", mod: true, shift: true }), label: "프로젝트 코드 검색" },
  { group: "보기", id: "togglePreview", keys: everywhere({ key: "j", mod: true }), label: "미리보기 패널 열기·닫기" },
  { group: "보기", id: "toggleTerminal", keys: everywhere({ ctrl: true, key: "`" }), label: "하단 패널 열기·닫기" },
  { group: "편집기", id: "toggleSplit", keys: everywhere({ key: "\\", mod: true }), label: "편집기 분할" }
];

export const EDITOR_SHORTCUTS: readonly ShortcutDefinition<EditorShortcutId>[] = [
  { group: "편집기", id: "editorCommands", keys: everywhere({ key: "F1" }), label: "편집기 명령 (Monaco)" },
  { group: "편집기", id: "formatDocument", keys: everywhere({ alt: true, key: "f", shift: true }), label: "문서 서식 정리" },
  { group: "편집기", id: "find", keys: everywhere({ key: "f", mod: true }), label: "파일에서 찾기" },
  { group: "편집기", id: "replace", keys: { mac: [{ alt: true, key: "f", mod: true }], other: [{ key: "h", mod: true }] }, label: "파일에서 바꾸기" },
  { group: "편집기", id: "toggleComment", keys: everywhere({ key: "/", mod: true }), label: "줄 주석 켜기·끄기" },
  { group: "편집기", id: "undo", keys: everywhere({ key: "z", mod: true }), label: "실행 취소" },
  { group: "편집기", id: "redo", keys: { mac: [{ key: "z", mod: true, shift: true }], other: [{ key: "y", mod: true }, { key: "z", mod: true, shift: true }] }, label: "다시 실행" },
  { group: "편집기", id: "addNextOccurrence", keys: everywhere({ key: "d", mod: true }), label: "다음 일치 항목 선택 추가" },
  { group: "편집기", id: "moveLine", keys: everywhere({ alt: true, key: "ArrowUp" }, { alt: true, key: "ArrowDown" }), label: "줄 위·아래로 옮기기" },
  { group: "편집기", id: "copyLine", keys: everywhere({ alt: true, key: "ArrowDown", shift: true }), label: "줄 아래로 복사" },
  { group: "편집기", id: "goToDefinition", keys: everywhere({ key: "F12" }), label: "정의로 이동" },
  { group: "편집기", id: "renameSymbol", keys: everywhere({ key: "F2" }), label: "기호 이름 바꾸기" }
];

export const SHORTCUT_GROUPS: readonly StudioShortcutGroup[] = ["일반", "파일", "보기", "편집기"];

/** Keys typed with Shift on common layouts; their chords ignore the Shift state. */
const SHIFTED_SYMBOLS = new Set(["?"]);

const MAC_KEY_LABELS: Readonly<Record<string, string>> = {
  ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", Enter: "↩", Escape: "⎋"
};
const OTHER_KEY_LABELS: Readonly<Record<string, string>> = {
  ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", Escape: "Esc"
};

export function detectKeyPlatform(platform = typeof navigator === "undefined" ? "" : navigator.platform): KeyPlatform {
  return /Mac|iPhone|iPad/u.test(platform) ? "mac" : "other";
}

function keyLabel(key: string, platform: KeyPlatform): string {
  const labels = platform === "mac" ? MAC_KEY_LABELS : OTHER_KEY_LABELS;
  return labels[key] ?? (key.length === 1 ? key.toUpperCase() : key);
}

/** "⌘⇧P" on macOS, "Ctrl+Shift+P" elsewhere. */
export function formatChord(chord: KeyChord, platform: KeyPlatform): string {
  const key = keyLabel(chord.key, platform);
  if (platform === "mac") {
    return `${chord.ctrl ? "⌃" : ""}${chord.alt ? "⌥" : ""}${chord.shift ? "⇧" : ""}${chord.mod ? "⌘" : ""}${key}`;
  }
  const parts = [chord.ctrl || chord.mod ? "Ctrl" : undefined, chord.shift ? "Shift" : undefined, chord.alt ? "Alt" : undefined, key];
  return parts.filter((part) => part !== undefined).join("+");
}

type ShortcutLookup = StudioShortcutId | EditorShortcutId;

function findDefinition(id: ShortcutLookup): ShortcutDefinition<ShortcutLookup> | undefined {
  return STUDIO_SHORTCUTS.find((shortcut) => shortcut.id === id) ?? EDITOR_SHORTCUTS.find((shortcut) => shortcut.id === id);
}

/** The label of a shortcut's main chord, for buttons, menus and the palette. */
export function shortcutLabel(id: ShortcutLookup, platform: KeyPlatform = detectKeyPlatform()): string {
  const chord = findDefinition(id)?.keys[platform][0];
  return chord === undefined ? "" : formatChord(chord, platform);
}

export type ShortcutKeyEvent = Pick<KeyboardEvent, "altKey" | "ctrlKey" | "key" | "metaKey" | "shiftKey">;

/**
 * Whether `event` is `chord`. `mod` accepts ⌘ or Ctrl on every platform, as the Studio always
 * has, so Ctrl+S still saves on a Mac. A printed symbol that needs Shift ("?") ignores Shift.
 */
export function matchesChord(event: ShortcutKeyEvent, chord: KeyChord): boolean {
  const commandHeld = event.metaKey || event.ctrlKey;
  if (chord.mod === true) {
    if (!commandHeld) return false;
    if (chord.ctrl !== true && event.ctrlKey && event.metaKey) return false;
  } else if (chord.ctrl === true) {
    if (!event.ctrlKey || event.metaKey) return false;
  } else if (commandHeld) {
    return false;
  }
  if (Boolean(chord.alt) !== event.altKey) return false;
  if (!SHIFTED_SYMBOLS.has(chord.key) && Boolean(chord.shift) !== event.shiftKey) return false;
  return event.key.toLowerCase() === chord.key.toLowerCase();
}

/** The Studio shortcut `event` triggers, if any. `inText` is true when focus is in a text field or the code editor. */
export function matchStudioShortcut(event: ShortcutKeyEvent, options: Readonly<{ inText: boolean; platform: KeyPlatform }>): StudioShortcutId | undefined {
  for (const shortcut of STUDIO_SHORTCUTS) {
    for (const chord of shortcut.keys[options.platform]) {
      if (chord.outsideText === true && options.inText) continue;
      if (matchesChord(event, chord)) return shortcut.id;
    }
  }
  return undefined;
}

/** Text fields, contenteditable regions and the editor's hidden textarea all take typed keys. */
export function isTextTarget(target: EventTarget | null): boolean {
  if (typeof Element === "undefined" || !(target instanceof Element)) return false;
  return target.closest("input, textarea, select, [contenteditable=''], [contenteditable='true'], .monaco-editor, .xterm") !== null;
}
