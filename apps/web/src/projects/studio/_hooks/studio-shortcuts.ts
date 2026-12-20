"use client";

import { useEffect, useRef } from "react";

import { commandForShortcut, openStudioPalette, studioCommands } from "@/projects/studio/_hooks/studio-commands.ts";
import { detectKeyPlatform, isTextTarget, matchStudioShortcut } from "@/projects/studio/_utils/studio-shortcuts.ts";
import type { StudioShellSession } from "@/projects/studio/_utils/studio-shell-session.ts";

/**
 * Runs the Studio's keyboard shortcuts from the shortcut registry. It listens in the capture
 * phase so the code editor and terminal cannot swallow them first; keys that type text (`?`)
 * only count outside text fields and the editor, where Monaco keeps its own (⌘/ comments a line).
 */
export function useStudioShortcuts(session: StudioShellSession): void {
  const latest = useRef(session);
  latest.current = session;
  useEffect(() => {
    const platform = detectKeyPlatform();
    function handle(event: KeyboardEvent): void {
      if (event.isComposing) return;
      const shortcut = matchStudioShortcut(event, { inText: isTextTarget(event.target), platform });
      if (shortcut === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      const current = latest.current;
      if (shortcut === "commandPalette" || shortcut === "quickOpen") {
        const prefix = shortcut === "commandPalette" ? ">" : "";
        const showsSameMode = current.isQuickOpenOpen && current.quickOpenQuery.startsWith(">") === (prefix === ">");
        if (showsSameMode) current.setIsQuickOpenOpen(false);
        else openStudioPalette(current, prefix);
        return;
      }
      if (shortcut === "shortcuts") {
        current.setIsQuickOpenOpen(false);
        current.setIsShortcutSheetOpen((open) => !open);
        return;
      }
      current.setIsQuickOpenOpen(false);
      const command = commandForShortcut(studioCommands(current), shortcut);
      if (command !== undefined && command.disabledReason === undefined) command.run();
    }
    globalThis.addEventListener("keydown", handle, true);
    return () => globalThis.removeEventListener("keydown", handle, true);
  }, []);
}
