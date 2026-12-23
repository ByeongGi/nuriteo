"use client";

import { useEffect, useRef, useState } from "react";

import { ConfirmationDialog } from "#src/components/ui/confirmation-dialog.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

/** Shared by every guard on the page, so confirming once is enough when several forms have changes. */
let isLeaving = false;

/** Asks before a link or closing the tab throws away changes. */
export function UnsavedChangesGuard({
  description,
  when
}: Readonly<{
  description?: string;
  when: boolean;
}>) {
  const t = useMessages();
  const anchor = useRef<HTMLAnchorElement>(null);
  const [isAsking, setIsAsking] = useState(false);

  useEffect(() => {
    if (!when) return;

    function preventWindowClose(event: BeforeUnloadEvent) {
      if (isLeaving) return;
      event.preventDefault();
      event.returnValue = "";
    }

    function confirmInternalNavigation(event: MouseEvent) {
      if (
        isLeaving ||
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        !(event.target instanceof Element)
      )
        return;

      const link = event.target.closest<HTMLAnchorElement>("a[href]");
      if (!link || link.target === "_blank" || link.hasAttribute("download")) return;
      const destination = new URL(link.href, window.location.href);
      if (destination.origin !== window.location.origin || destination.href === window.location.href) return;
      if (destination.pathname === window.location.pathname && destination.hash !== "") return;

      event.preventDefault();
      event.stopImmediatePropagation();
      anchor.current = link;
      setIsAsking(true);
    }

    window.addEventListener("beforeunload", preventWindowClose);
    document.addEventListener("click", confirmInternalNavigation, true);
    return () => {
      window.removeEventListener("beforeunload", preventWindowClose);
      document.removeEventListener("click", confirmInternalNavigation, true);
    };
  }, [when]);

  function leave() {
    const link = anchor.current;
    setIsAsking(false);
    if (!link) return;
    isLeaving = true;
    // Clicking the original link keeps its own behaviour, such as the full page load Studio needs.
    if (link.isConnected) link.click();
    else window.location.assign(link.href);
    window.setTimeout(() => {
      isLeaving = false;
    }, 1_000);
  }

  return (
    <ConfirmationDialog
      cancelLabel={t.unsavedChanges.keepEditing}
      confirmLabel={t.unsavedChanges.leave}
      description={description ?? t.unsavedChanges.description}
      open={isAsking}
      title={t.unsavedChanges.title}
      onCancel={() => setIsAsking(false)}
      onConfirm={leave}
    />
  );
}
