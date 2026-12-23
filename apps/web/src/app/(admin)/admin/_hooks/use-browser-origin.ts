"use client";

import { useSyncExternalStore } from "react";

const subscribe = () => () => undefined;

/** Undefined while rendering on the server, where the address people use is not known. */
export function useBrowserOrigin(): string | undefined {
  return useSyncExternalStore(
    subscribe,
    () => window.location.origin,
    () => undefined
  );
}
