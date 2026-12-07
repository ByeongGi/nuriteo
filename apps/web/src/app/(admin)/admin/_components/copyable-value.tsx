"use client";

import { useCopy } from "@/app/(admin)/admin/_hooks/use-copy.ts";
import { Button } from "@/components/ui/button.tsx";

interface CopyableValueProps {
  readonly description?: string;
  readonly label: string;
  readonly value: string;
}

export function CopyableValue({ description, label, value }: CopyableValueProps) {
  const { copy, result } = useCopy();
  return (
    <div className="grid min-w-0 gap-1.5">
      <span className="text-sm font-medium text-foreground">{label}</span>
      <div className="flex min-w-0 gap-2 max-[40rem]:flex-col">
        <output aria-label={label} className="min-w-0 flex-1 select-all rounded-md bg-subtle px-3 py-2.5 font-mono text-xs leading-5 text-foreground [overflow-wrap:anywhere]">{value}</output>
        <Button className="shrink-0" onClick={() => void copy(value)}>{result === "copied" ? "복사됨" : "복사"}</Button>
      </div>
      {description === undefined ? null : <p className="m-0 text-xs text-muted-foreground">{description}</p>}
      <p className={result === "failed" ? "m-0 text-xs text-danger" : "sr-only"} aria-live="polite">
        {result === "failed" ? "복사하지 못했습니다. 값을 직접 선택해 복사하세요." : null}
        {result === "copied" ? "복사했습니다." : null}
      </p>
    </div>
  );
}
