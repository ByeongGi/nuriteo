"use client";

import type { ProjectSource } from "@nuriteo/embed-sdk";

import { Button } from "#src/components/ui/button.tsx";
import { DialogActions, DialogBackdrop, DialogClose, DialogDescription, DialogPopup, DialogPortal, DialogRoot, DialogTitle, DialogTrigger, DialogViewport } from "#src/components/ui/dialog.tsx";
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

const AUDIENCE_DESCRIPTIONS = {
  public: "문서나 블로그에 붙여 넣으면 이 프로젝트를 바로 보고 실행할 수 있습니다. 방문자가 고친 내용은 저장되지 않습니다.",
  share: "코드에 공유 링크가 들어 있습니다. 코드를 넣은 페이지를 보는 사람은 누구나 이 프로젝트를 읽을 수 있고, 링크를 폐기하면 임베드도 함께 막힙니다. 조직 멤버 전용 링크는 로그인한 멤버에게만 보입니다.",
  "signed-in": "이 프로젝트를 볼 수 있는 사람이 로그인한 상태에서만 보입니다. 다른 사이트에 넣으려면 관리자가 그 사이트를 임베드 허용 출처에 추가해야 합니다."
} as const;

/** "임베드": builds the iframe (and SDK) code for a project with the URL options, ready to copy. */
export function EmbedCodeDialog({ audience, onOpenChange, open, source, title, triggerClassName, triggerLabel }: Props) {
  const embed = useEmbedCode(source, title);
  return (
    <DialogRoot {...(open === undefined ? {} : { open })} {...(onOpenChange === undefined ? {} : { onOpenChange: (next: boolean) => onOpenChange(next) })}>
      {triggerLabel === undefined ? null : <DialogTrigger render={<Button className={triggerClassName} type="button" />}>{triggerLabel}</DialogTrigger>}
      <DialogPortal>
        <DialogBackdrop />
        <DialogViewport>
          <DialogPopup className="max-w-2xl">
            <DialogTitle>임베드</DialogTitle>
            <DialogDescription>
              {AUDIENCE_DESCRIPTIONS[audience]}
            </DialogDescription>
            <div className="mt-5 grid gap-4">
              <div className="grid gap-1.5">
                <span className="text-sm font-medium text-foreground">처음 보이는 화면</span>
                <SegmentedControl aria-label="처음 보이는 화면" options={EMBED_VIEW_OPTIONS} value={embed.view} onValueChange={embed.setView} />
              </div>
              <TextField
                density="compact"
                description="쉼표로 여러 파일을 적으면 탭으로 열리고 첫 파일이 보입니다."
                label="열 파일"
                placeholder="src/App.tsx, README.md"
                value={embed.files}
                onChange={(event) => embed.setFiles(event.currentTarget.value)}
              />
              <div className="grid grid-cols-2 gap-4 max-[40rem]:grid-cols-1">
                <SelectField density="compact" label="테마" options={EMBED_THEME_OPTIONS} value={embed.theme} onValueChange={(value) => embed.setTheme(value as typeof embed.theme)} />
                <TextField density="compact" label="미리보기 시작 경로" placeholder="/" value={embed.initialPath} onChange={(event) => embed.setInitialPath(event.currentTarget.value)} />
              </div>
              <div className="grid gap-2">
                <SwitchField label="터미널 표시" checked={embed.terminal} onCheckedChange={embed.setTerminal} />
                <SwitchField label="파일 탐색기 숨기기" checked={embed.hideExplorer} onCheckedChange={embed.setHideExplorer} />
                <SwitchField label="눌러서 불러오기" description="방문자가 누르기 전까지 프로젝트를 실행하지 않습니다. 한 페이지에 여러 개를 넣을 때 좋습니다." checked={embed.clickToLoad} onCheckedChange={embed.setClickToLoad} />
              </div>
              <TextareaField className="font-mono" label="HTML" readOnly rows={4} value={embed.iframe} onFocus={(event) => event.currentTarget.select()} />
              <TextareaField className="font-mono" description="@nuriteo/embed-sdk로 넣으면 파일을 쓰거나 미리보기 주소를 읽는 등 페이지에서 프로젝트를 조종할 수 있습니다." label="JavaScript SDK" readOnly rows={6} value={embed.sdk} onFocus={(event) => event.currentTarget.select()} />
            </div>
            <DialogActions>
              <span aria-live="polite" className="mr-auto self-center text-sm text-muted-foreground">
                {embed.copyResult === "copied" ? "복사했습니다." : null}
                {embed.copyResult === "failed" ? "복사하지 못했습니다. 위 칸에서 직접 복사하세요." : null}
              </span>
              <DialogClose render={<Button type="button" variant="secondary">닫기</Button>} />
              <Button type="button" variant="primary" onClick={() => void embed.copyIframe()}>HTML 복사</Button>
            </DialogActions>
          </DialogPopup>
        </DialogViewport>
      </DialogPortal>
    </DialogRoot>
  );
}
