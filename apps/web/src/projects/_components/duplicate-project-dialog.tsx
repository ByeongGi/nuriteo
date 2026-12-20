"use client";

import { DialogBackdrop, DialogClose, DialogDescription, DialogPopup, DialogPortal, DialogRoot, DialogTitle, DialogViewport } from "#src/components/ui/dialog.tsx";
import { Button } from "#src/components/ui/button.tsx";
import { DuplicateProjectForm, type DuplicateProjectFormProps } from "@/projects/_components/duplicate-project-form.tsx";

export interface DuplicateProjectDialogProps extends DuplicateProjectFormProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

export function DuplicateProjectDialog({ open, onOpenChange, ...form }: DuplicateProjectDialogProps) {
  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogBackdrop />
        <DialogViewport>
          <DialogPopup className="grid gap-4">
            <div>
              <DialogTitle className="m-0">프로젝트 복제</DialogTitle>
              <DialogDescription className="m-0 mt-2">{`‘${form.sourceName}’을(를) 새 프로젝트로 복제합니다. 복제본은 원본과 따로 저장됩니다.`}</DialogDescription>
            </div>
            {open ? <DuplicateProjectForm {...form} /> : null}
            <DialogClose render={<Button className="justify-self-end" size="sm" type="button" variant="ghost">닫기</Button>} />
          </DialogPopup>
        </DialogViewport>
      </DialogPortal>
    </DialogRoot>
  );
}
