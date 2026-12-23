"use client";

import { useEffect, useState, type CSSProperties } from "react";

import {
  COARSE_POINTER_MEDIA_QUERY,
  PHONE_MEDIA_QUERY,
  studioLayoutFor,
  visualViewportBox,
  type StudioLayout
} from "@/projects/studio/_utils/studio-layout.ts";

function currentLayout(): StudioLayout {
  if (typeof globalThis.matchMedia !== "function") return "desktop";
  return studioLayoutFor({
    coarsePointer: globalThis.matchMedia(COARSE_POINTER_MEDIA_QUERY).matches,
    narrow: globalThis.matchMedia(PHONE_MEDIA_QUERY).matches
  });
}

/** The Studio is client-only (`ssr: false`), so the first render already knows the device. */
export function useStudioLayout(): StudioLayout {
  const [layout, setLayout] = useState<StudioLayout>(currentLayout);
  useEffect(() => {
    const queries = [PHONE_MEDIA_QUERY, COARSE_POINTER_MEDIA_QUERY].map((query) => globalThis.matchMedia(query));
    const update = () => setLayout(currentLayout());
    for (const query of queries) query.addEventListener("change", update);
    update();
    return () => {
      for (const query of queries) query.removeEventListener("change", update);
    };
  }, []);
  return layout;
}

/** Keeps a touch layout inside the visual viewport while the on-screen keyboard is open. */
export function useVisualViewportStyle(enabled: boolean): CSSProperties | undefined {
  const [box, setBox] = useState<ReturnType<typeof visualViewportBox>>();
  useEffect(() => {
    const viewport = globalThis.visualViewport;
    if (!enabled || !viewport) {
      setBox(undefined);
      return;
    }
    const update = () => {
      const next = visualViewportBox(viewport, globalThis.innerHeight);
      setBox((current) =>
        current?.height === next?.height && current?.offsetTop === next?.offsetTop ? current : next
      );
    };
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    update();
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
    };
  }, [enabled]);
  if (box === undefined) return undefined;
  return { height: box.height, transform: box.offsetTop > 0 ? `translateY(${box.offsetTop}px)` : undefined };
}
