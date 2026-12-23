import type { Messages } from "#src/i18n/messages/index.ts";

/**
 * How the Studio arranges its panes for the device it runs on.
 * - `phone`: narrower than 48rem. One pane at a time under a bottom tab bar, view-only until the user turns editing on.
 * - `tablet`: 48rem or wider with a coarse (touch) pointer. The desktop panes with touch-sized controls and splitters.
 * - `desktop`: everything else.
 */
export type StudioLayout = "desktop" | "phone" | "tablet";

/** The pane a phone shows. */
export type StudioMobilePane = "editor" | "files" | "preview" | "terminal";

/** Matches the Tailwind `max-[48rem]` breakpoint the Studio styles use. */
export const PHONE_MEDIA_QUERY = "(max-width: 47.99rem)";
export const COARSE_POINTER_MEDIA_QUERY = "(pointer: coarse)";

/** Each pane's label is a key of `studioFeatures.mobile`. */
export const STUDIO_MOBILE_PANES = [
  { icon: "files", id: "files", label: "paneFiles" },
  { icon: "code", id: "editor", label: "paneEditor" },
  { icon: "panelRight", id: "preview", label: "panePreview" },
  { icon: "terminal", id: "terminal", label: "paneTerminal" }
] as const satisfies readonly {
  readonly icon: string;
  readonly id: StudioMobilePane;
  readonly label: keyof Messages["studioFeatures"]["mobile"];
}[];

export function studioLayoutFor({
  coarsePointer,
  narrow
}: Readonly<{ coarsePointer: boolean; narrow: boolean }>): StudioLayout {
  if (narrow) return "phone";
  return coarsePointer ? "tablet" : "desktop";
}

/** The editor is read-only when the draft is, and on a phone until the user turns editing on. */
export function isStudioEditorReadOnly({
  canWrite,
  isMobileEditing,
  layout
}: Readonly<{
  canWrite: boolean;
  isMobileEditing: boolean;
  layout: StudioLayout;
}>): boolean {
  if (!canWrite) return true;
  return layout === "phone" && !isMobileEditing;
}

/**
 * The on-screen keyboard shrinks the visual viewport but not the layout viewport, and iOS pans the
 * page to keep the caret visible. Sizing the Studio to the visual viewport and following its offset
 * keeps the header, the focused input and the tab bar on screen.
 */
export function visualViewportBox(
  viewport: Readonly<{ height: number; offsetTop: number }>,
  layoutHeight: number
): { readonly height: number; readonly offsetTop: number } | undefined {
  const keyboardOpen = layoutHeight - viewport.height > 1 || viewport.offsetTop > 0;
  if (!keyboardOpen) return undefined;
  return { height: Math.round(viewport.height), offsetTop: Math.round(viewport.offsetTop) };
}

/** Palette commands that only arrange desktop panes, or size the preview for a screen the phone already is. */
export function isPhoneHiddenCommand(id: string): boolean {
  return (
    id === "view.sidebar" ||
    id === "view.focus" ||
    id === "view.preview" ||
    id === "view.bottomPanel" ||
    id === "editor.split" ||
    id.startsWith("viewport.")
  );
}

/** The phone pane a palette command's result appears in, if it has one. */
export function phonePaneForCommand(id: string): StudioMobilePane | undefined {
  if (
    id === "view.explorer" ||
    id === "view.search" ||
    id === "file.new" ||
    id === "file.newFolder" ||
    id === "file.rename"
  )
    return "files";
  if (id.startsWith("terminal.") || id === "view.problems" || id === "view.console" || id === "view.ports")
    return "terminal";
  if (id.startsWith("run.")) return "preview";
  if (id.startsWith("editor.")) return "editor";
  return undefined;
}

/**
 * The phone panes an embed's view allows: `view=preview` leaves only the preview, `view=editor`
 * everything but it. The full Studio always has all four.
 */
export function phonePanesFor({
  editorOpen,
  embedded,
  previewOpen
}: Readonly<{ editorOpen: boolean; embedded: boolean; previewOpen: boolean }>): readonly StudioMobilePane[] {
  const panes = STUDIO_MOBILE_PANES.map((pane) => pane.id);
  if (!embedded) return panes;
  return panes.filter((pane) => (pane === "preview" ? previewOpen : editorOpen));
}

/** The pane to switch to when the shown one is no longer allowed: the editor if it can, else the first allowed. */
export function phonePaneFallback(
  pane: StudioMobilePane,
  panes: readonly StudioMobilePane[]
): StudioMobilePane | undefined {
  if (panes.includes(pane)) return undefined;
  if (panes.includes("editor")) return "editor";
  return panes[0];
}
