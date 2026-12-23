"use client";

import { useMessages } from "#src/i18n/i18n-provider.tsx";

import type { ProjectSource } from "@nuriteo/embed-sdk";

import { Button } from "#src/components/ui/button.tsx";
import {
  DialogActions,
  DialogBackdrop,
  DialogClose,
  DialogDescription,
  DialogPopup,
  DialogPortal,
  DialogRoot,
  DialogTitle,
  DialogTrigger,
  DialogViewport
} from "#src/components/ui/dialog.tsx";
import { SelectField, TextField, TextareaField } from "#src/components/ui/field.tsx";
import { SegmentedControl } from "#src/components/ui/segmented-control.tsx";
import { SwitchField } from "#src/components/ui/switch.tsx";
import { EMBED_THEME_OPTIONS, EMBED_VIEW_OPTIONS, useEmbedCode } from "#src/embed/_hooks/use-embed-code.ts";

interface Props {
  /** What the embed shows. */
  readonly source: ProjectSource;
  readonly title: string;
  /** A button with this label opens the dialog; leave it out to control the dialog with open. */
  readonly triggerLabel?: string;
  readonly triggerClassName?: string;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  /** Who can see the embed; shown so nobody expects a private project to show on a public blog. */
  readonly audience: "public" | "share" | "signed-in";
}

const AUDIENCE_DESCRIPTION_KEYS = {
  public: "audiencePublic",
  share: "audienceShare",
  "signed-in": "audienceSignedIn"
} as const;

/** "임베드": builds the iframe (and SDK) code for a project with the URL options, ready to copy. */
export function EmbedCodeDialog({
  audience,
  onOpenChange,
  open,
  source,
  title,
  triggerClassName,
  triggerLabel
}: Props) {
  const d = useMessages().embed.dialog;
  const embed = useEmbedCode(source, title);
  const viewOptions = EMBED_VIEW_OPTIONS.map((option) => ({ ...option, label: d[option.label] }));
  const themeOptions = EMBED_THEME_OPTIONS.map((option) => ({ ...option, label: d[option.label] }));
  return (
    <DialogRoot
      {...(open === undefined ? {} : { open })}
      {...(onOpenChange === undefined ? {} : { onOpenChange: (next: boolean) => onOpenChange(next) })}
    >
      {triggerLabel === undefined ? null : (
        <DialogTrigger render={<Button className={triggerClassName} type="button" />}>{triggerLabel}</DialogTrigger>
      )}
      <DialogPortal>
        <DialogBackdrop />
        <DialogViewport>
          <DialogPopup className="max-w-2xl">
            <DialogTitle>{d.title}</DialogTitle>
            <DialogDescription>{d[AUDIENCE_DESCRIPTION_KEYS[audience]]}</DialogDescription>
            <div className="mt-5 grid gap-4">
              <div className="grid gap-1.5">
                <span className="text-sm font-medium text-foreground">{d.initialView}</span>
                <SegmentedControl
                  aria-label={d.initialView}
                  options={viewOptions}
                  value={embed.view}
                  onValueChange={embed.setView}
                />
              </div>
              <TextField
                density="compact"
                description={d.filesDescription}
                label={d.filesLabel}
                placeholder="src/App.tsx, README.md"
                value={embed.files}
                onChange={(event) => embed.setFiles(event.currentTarget.value)}
              />
              <div className="grid grid-cols-2 gap-4 max-[40rem]:grid-cols-1">
                <SelectField
                  density="compact"
                  label={d.theme}
                  options={themeOptions}
                  value={embed.theme}
                  onValueChange={(value) => embed.setTheme(value as typeof embed.theme)}
                />
                <TextField
                  density="compact"
                  label={d.initialPath}
                  placeholder="/"
                  value={embed.initialPath}
                  onChange={(event) => embed.setInitialPath(event.currentTarget.value)}
                />
              </div>
              <div className="grid gap-2">
                <SwitchField label={d.showTerminal} checked={embed.terminal} onCheckedChange={embed.setTerminal} />
                <SwitchField
                  label={d.hideExplorer}
                  checked={embed.hideExplorer}
                  onCheckedChange={embed.setHideExplorer}
                />
                <SwitchField
                  label={d.clickToLoad}
                  description={d.clickToLoadDescription}
                  checked={embed.clickToLoad}
                  onCheckedChange={embed.setClickToLoad}
                />
              </div>
              <TextareaField
                className="font-mono"
                label="HTML"
                readOnly
                rows={4}
                value={embed.iframe}
                onFocus={(event) => event.currentTarget.select()}
              />
              <TextareaField
                className="font-mono"
                description={d.sdkDescription}
                label="JavaScript SDK"
                readOnly
                rows={6}
                value={embed.sdk}
                onFocus={(event) => event.currentTarget.select()}
              />
            </div>
            <DialogActions>
              <span aria-live="polite" className="mr-auto self-center text-sm text-muted-foreground">
                {embed.copyResult === "copied" ? d.copied : null}
                {embed.copyResult === "failed" ? d.copyFailed : null}
              </span>
              <DialogClose
                render={
                  <Button type="button" variant="secondary">
                    {d.close}
                  </Button>
                }
              />
              <Button type="button" variant="primary" onClick={() => void embed.copyIframe()}>
                {d.copyHtml}
              </Button>
            </DialogActions>
          </DialogPopup>
        </DialogViewport>
      </DialogPortal>
    </DialogRoot>
  );
}
