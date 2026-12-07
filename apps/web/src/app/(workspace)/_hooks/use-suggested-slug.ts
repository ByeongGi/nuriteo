"use client";

import { useState } from "react";

import { suggestSlug } from "@/app/(workspace)/_utils/suggest-slug.ts";

/** Follows the name until the person types a slug, and again once they clear it. */
export function useSuggestedSlug() {
  const [slug, setSlug] = useState("");
  const [edited, setEdited] = useState(false);

  function changeName(name: string) {
    if (!edited) setSlug(suggestSlug(name));
  }

  function changeSlug(value: string) {
    setSlug(value);
    setEdited(value !== "");
  }

  return { changeName, changeSlug, slug };
}
