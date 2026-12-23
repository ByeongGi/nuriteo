"use client";

import { useCopy } from "@/app/(admin)/admin/_hooks/use-copy.ts";
import { Button } from "@/components/ui/button.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

interface CopyableValueProps {
  readonly description?: string;
  readonly label: string;
  readonly value: string;
}

export function CopyableValue({ description, label, value }: CopyableValueProps) {
  const text = useMessages().admin.common;
  const { copy, result } = useCopy();
  return (
    <div className="grid min-w-0 gap-1.5">
      <span className="text-sm font-medium text-foreground">{label}</span>
      <div className="flex min-w-0 gap-2 max-[40rem]:flex-col">
        <output
          aria-label={label}
          className="min-w-0 flex-1 select-all rounded-md bg-subtle px-3 py-2.5 font-mono text-xs leading-5 text-foreground [overflow-wrap:anywhere]"
        >
          {value}
        </output>
        <Button className="shrink-0" onClick={() => void copy(value)}>
          {result === "copied" ? text.copied : text.copy}
        </Button>
      </div>
      {description === undefined ? null : <p className="m-0 text-xs text-muted-foreground">{description}</p>}
      <p className={result === "failed" ? "m-0 text-xs text-danger" : "sr-only"} aria-live="polite">
        {result === "failed" ? text.copyFailed : null}
        {result === "copied" ? text.copyDone : null}
      </p>
    </div>
  );
}
