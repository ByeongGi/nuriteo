"use client";

import { useState } from "react";

import { Button } from "#src/components/ui/button.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { resetStudioTour } from "@/projects/studio/_utils/studio-tour.ts";

/** Clears this user's "tour seen" mark so the Studio tour shows on the next Studio open. */
export function StudioTourReset({ userId }: Readonly<{ userId: string }>) {
  const h = useMessages().accountPages.help;
  const [done, setDone] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button
        type="button"
        onClick={() => {
          resetStudioTour(userId);
          setDone(true);
        }}
      >
        {h.tourReset}
      </Button>
      <p className="m-0 text-sm text-muted-foreground" role="status">
        {done ? h.tourResetDone : h.tourResetHint}
      </p>
    </div>
  );
}
