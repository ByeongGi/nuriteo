"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button.tsx";
import { Panel } from "@/components/ui/panel.tsx";

type CopyResult = "copied" | "failed" | "idle";

const COPY_MESSAGE: Record<CopyResult, string> = {
  copied: "복사했습니다. 초대할 사람에게 직접 전달하세요.",
  failed: "복사하지 못했습니다. 링크를 선택해 직접 복사하세요.",
  idle: ""
};

/** Shows a link that the server never returns again. Mount it with the URL as key to reset the copy result. */
export function InvitationLink({ url }: Readonly<{ url: string }>) {
  const [copyResult, setCopyResult] = useState<CopyResult>("idle");

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopyResult("copied");
    } catch {
      setCopyResult("failed");
    }
  }

  return (
    <div aria-live="polite">
      <Panel description="아직 전달되지 않았습니다. 이 링크는 화면을 떠나면 다시 볼 수 없으니 지금 복사해 초대할 사람에게 보내세요." title="초대 링크를 만들었습니다">
        <output className="select-all break-all rounded-md bg-subtle p-3 font-mono text-sm">{url}</output>
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={() => void copy()}>링크 복사</Button>
          <span className="text-sm text-muted-foreground" role="status">{COPY_MESSAGE[copyResult]}</span>
        </div>
      </Panel>
    </div>
  );
}
