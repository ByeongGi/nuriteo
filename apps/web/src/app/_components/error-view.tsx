"use client";

import Link from "next/link";

import { SystemState } from "#src/app/_components/system-state.tsx";
import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { Button } from "#src/components/ui/button.tsx";

interface ErrorViewProps {
  readonly homeHref?: string | undefined;
  readonly homeLabel?: string | undefined;
  readonly onRetry: () => void;
  readonly reference?: string | undefined;
}

export function ErrorView({ homeHref = "/", homeLabel = "홈으로 가기", onRetry, reference }: ErrorViewProps) {
  return (
    <SystemState
      actions={(
        <>
          <Button variant="primary" onClick={onRetry}>다시 시도</Button>
          <Link className={buttonVariants({ className: "no-underline", variant: "ghost" })} href={homeHref}>{homeLabel}</Link>
        </>
      )}
      alert
      description="일시적인 문제일 수 있습니다. 이미 저장한 작업은 그대로 있지만, 저장하지 않은 입력은 다시 작성해야 할 수 있습니다."
      reference={reference}
      title="화면을 불러오지 못했습니다"
    />
  );
}
