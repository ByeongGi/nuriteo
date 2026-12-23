"use client";

import { startEmbedHost } from "@nuriteo/embed-sdk/host";
import { EmbedProtocolError } from "@nuriteo/embed-sdk/protocol";
import type { OriginAllowlist } from "@nuriteo/embed-sdk/protocol";
import { useEffect } from "react";

const nothingRuns = () => {
  throw new EmbedProtocolError("NOT_READY", "nothing runs in this frame; open the project in a new tab");
};

/**
 * Answers the SDK's handshake with no capabilities, for an embed that shows a message instead of
 * a Studio (a GitHub repository, or a page that is not cross-origin isolated). The SDK connects and
 * can read vm.capabilities instead of timing out.
 */
export function useIdleEmbedHost(allowlist: OriginAllowlist, enabled = true): void {
  useEffect(() => {
    if (!enabled || globalThis.parent === globalThis.self) return undefined;
    return startEmbedHost({
      self: globalThis,
      parent: globalThis.parent,
      allowlist: allowlist === "*" ? "*" : [globalThis.location.origin, ...allowlist],
      parentOrigin: globalThis.location.ancestorOrigins?.[0],
      capabilities: [],
      handlers: {
        writable: () => false,
        getFsSnapshot: nothingRuns,
        applyFsDiff: nothingRuns,
        openFile: nothingRuns,
        getPreviewUrl: () => null,
        setView: nothingRuns
      }
    });
  }, [allowlist, enabled]);
}
