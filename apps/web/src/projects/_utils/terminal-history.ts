/**
 * The Studio terminal's command history when the virtual kernel is off: one list per project,
 * shared by its terminal tabs and kept in localStorage so it outlives the page. (With the kernel
 * on, the shell keeps ~/.sh_history in the project's persisted file system instead.)
 */
export const TERMINAL_HISTORY_LIMIT = 500;
/** Longer commands still run; they are not worth keeping in history. */
const MAX_ENTRY_CHARS = 4_096;

const storageKey = (projectId: string): string => `nuriteo:terminal-history:v1:${projectId}`;

export function parseTerminalHistory(value: string | null | undefined): string[] {
  if (value === null || value === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry): entry is string => typeof entry === "string" && entry !== "")
      .slice(-TERMINAL_HISTORY_LIMIT);
  } catch {
    return [];
  }
}

/** The history after running `command`: an earlier copy moves to the end, as bash's erasedups does. */
export function appendTerminalHistory(history: readonly string[], command: string): string[] {
  const entry = command.trim();
  if (entry === "" || entry.length > MAX_ENTRY_CHARS) return [...history];
  return [...history.filter((item) => item !== entry), entry].slice(-TERMINAL_HISTORY_LIMIT);
}

export function readTerminalHistory(projectId: string): string[] {
  if (typeof globalThis.localStorage === "undefined") return [];
  try {
    return parseTerminalHistory(globalThis.localStorage.getItem(storageKey(projectId)));
  } catch {
    return [];
  }
}

export function writeTerminalHistory(projectId: string, history: readonly string[]): void {
  if (typeof globalThis.localStorage === "undefined") return;
  try {
    if (history.length === 0) globalThis.localStorage.removeItem(storageKey(projectId));
    else globalThis.localStorage.setItem(storageKey(projectId), JSON.stringify(history));
  } catch {
    // A full or blocked storage only costs the history its persistence.
  }
}
