"use client";

import { useState } from "react";

export function Counter() {
  const [count, setCount] = useState(0);
  const label = "count";
  return (
    <div className="flex items-center gap-2">
      <button id="counter" type="button" className="rounded-full bg-foreground px-4 py-2 text-background" onClick={() => setCount(count + 1)}>
        {label}:{count}
      </button>
      <span id="public-env">{process.env.NEXT_PUBLIC_GREETING ?? "unset"}</span>
    </div>
  );
}
