"use client";

import { useState } from "react";

import { Button } from "#src/components/ui/button.tsx";
import { resetStudioTour } from "@/projects/studio/_utils/studio-tour.ts";

/** Clears this user's "tour seen" mark so the Studio tour shows on the next Studio open. */
export function StudioTourReset({ userId }: Readonly<{ userId: string }>) {
  const [done, setDone] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button type="button" onClick={() => { resetStudioTour(userId); setDone(true); }}>Studio 둘러보기 다시 보기</Button>
      <p className="m-0 text-sm text-muted-foreground" role="status">
        {done ? "다음에 Studio를 열면 둘러보기가 다시 나옵니다." : "Studio 안에서는 ⋯ 메뉴의 ‘Studio 둘러보기’로 바로 볼 수 있습니다."}
      </p>
    </div>
  );
}
