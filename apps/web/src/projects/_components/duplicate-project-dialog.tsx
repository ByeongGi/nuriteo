"use client";

import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import {
  DialogBackdrop,
  DialogClose,
  DialogDescription,
  DialogPopup,
  DialogPortal,
  DialogRoot,
  DialogTitle,
  DialogViewport
} from "#src/components/ui/dialog.tsx";
import { Button } from "#src/components/ui/button.tsx";
import {
  DuplicateProjectForm,
  type DuplicateProjectFormProps
} from "@/projects/_components/duplicate-project-form.tsx";

export interface DuplicateProjectDialogProps extends DuplicateProjectFormProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

export function DuplicateProjectDialog({ open, onOpenChange, ...form }: DuplicateProjectDialogProps) {
  const d = useMessages().projectPanels.duplicate;
  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogBackdrop />
        <DialogViewport>
          <DialogPopup className="grid gap-4">
            <div>
              <DialogTitle className="m-0">{d.dialogTitle}</DialogTitle>
              <DialogDescription className="m-0 mt-2">
                {formatMessage(d.dialogDescription, { name: form.sourceName })}
              </DialogDescription>
            </div>
            {open ? <DuplicateProjectForm {...form} /> : null}
            <DialogClose
              render={
                <Button className="justify-self-end" size="sm" type="button" variant="ghost">
                  {d.close}
                </Button>
              }
            />
          </DialogPopup>
        </DialogViewport>
      </DialogPortal>
    </DialogRoot>
  );
}
