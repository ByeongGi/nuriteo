"use client";

import { Button } from "#src/components/ui/button.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { StudioIcon } from "@/projects/studio/_components/studio-icon.tsx";
import { STUDIO_MOBILE_PANES, phonePanesFor } from "@/projects/studio/_utils/studio-layout.ts";
import type { StudioShellSession } from "@/projects/studio/_utils/studio-shell-session.ts";

/** The phone Studio's pane switcher. Each tab shows one pane in the whole workbench. */
export function StudioMobileTabBar({ session }: { readonly session: StudioShellSession }) {
  const m = useMessages().studioFeatures.mobile;
  const { css, embed, isEditorOpen, isPreviewOpen, mobilePane, showMobilePane } = session;
  const available = phonePanesFor({
    editorOpen: isEditorOpen,
    embedded: embed !== undefined,
    previewOpen: isPreviewOpen
  });
  // An embed showing one view has nothing to switch to.
  if (available.length < 2) return null;
  return (
    <nav className={css.mobileTabs()} aria-label={m.tabs}>
      {STUDIO_MOBILE_PANES.filter((pane) => available.includes(pane.id)).map((pane) => (
        <Button
          className={css.mobileTab()}
          key={pane.id}
          type="button"
          variant="ghost"
          aria-current={mobilePane === pane.id ? "page" : undefined}
          onClick={() => showMobilePane(pane.id)}
        >
          <StudioIcon name={pane.icon} />
          <span>{m[pane.label]}</span>
        </Button>
      ))}
    </nav>
  );
}

/** A phone opens files view-only, so taps scroll instead of raising the keyboard; this turns editing on. */
export function StudioMobileEditToggle({ session }: { readonly session: StudioShellSession }) {
  const m = useMessages().studioFeatures.mobile;
  const { canWriteLocalDraft, css, isMobileEditing, layout, setIsMobileEditing } = session;
  if (layout !== "phone" || !canWriteLocalDraft) return null;
  return (
    <Button
      className={css.mobileEditToggle()}
      type="button"
      variant="ghost"
      aria-label={m.editMode}
      aria-pressed={isMobileEditing}
      title={isMobileEditing ? m.editOff : m.editOn}
      onClick={() => setIsMobileEditing((current) => !current)}
    >
      <StudioIcon name={isMobileEditing ? "check" : "rename"} />
      {m.edit}
    </Button>
  );
}
