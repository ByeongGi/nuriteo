"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

type CopyResult = "copied" | "failed" | "idle";

/** Shows a link that the server never returns again. Mount it with the URL as key to reset the copy result. */
export function InvitationLink({ url }: Readonly<{ url: string }>) {
  const [copyResult, setCopyResult] = useState<CopyResult>("idle");
  const l = useMessages().workspacePages.invitationLink;
  const copyMessage: Record<CopyResult, string> = { copied: l.copied, failed: l.copyFailed, idle: "" };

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
      <Panel description={l.description} title={l.title}>
        <output className="select-all break-all rounded-md bg-subtle p-3 font-mono text-sm">{url}</output>
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={() => void copy()}>{l.copy}</Button>
          <span className="text-sm text-muted-foreground" role="status">
            {copyMessage[copyResult]}
          </span>
        </div>
      </Panel>
    </div>
  );
}
