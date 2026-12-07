"use client";

import { useState } from "react";

export function useCopy() {
  const [result, setResult] = useState<"copied" | "failed">();

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setResult("copied");
    } catch {
      setResult("failed");
    }
  }

  return { copy, result };
}
