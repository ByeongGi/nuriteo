"use client";

import { useRouter } from "next/navigation";
import { useDeferredValue, useMemo, useState } from "react";

import { notificationCopy } from "@/app/(authenticated)/notifications/_utils/notification-copy.ts";
import { useMessages } from "@/i18n/i18n-provider.tsx";
import type { Messages } from "@/i18n/messages/index.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { ApiError } from "@/services/http/api.ts";
import { listNotifications, updateNotificationStatus } from "@/services/notifications/api.ts";

import type { NotificationInbox, NotificationInboxItem, NotificationStatus } from "@nuriteo/api-client";

type View = "active" | "archived";
type ClassificationFilter = "all" | NotificationInboxItem["classification"];

// A shorter list is faster to read than to search.
const FILTERABLE_ITEM_COUNT = 6;

export function useNotificationCenter(initialActive: NotificationInbox, initialArchived: NotificationInbox) {
  const t = useMessages();
  const m = t.accountPages.notifications;
  const router = useRouter();
  const mutation = useExclusiveMutation();
  const [view, setView] = useState<View>("active");
  const [active, setActive] = useState(initialActive);
  const [archived, setArchived] = useState(initialArchived);
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [classification, setClassification] = useState<ClassificationFilter>("all");
  const [feedback, setFeedback] = useState<{ readonly error: boolean; readonly text: string }>();
  const collection = view === "active" ? active : archived;
  const normalizedQuery = deferredQuery.trim().toLocaleLowerCase("ko-KR");
  const visibleItems = useMemo(
    () =>
      collection.items.filter((item) => {
        if (classification !== "all" && item.classification !== classification) return false;
        const { summary, title } = notificationCopy(item, t);
        return normalizedQuery === "" || `${title} ${summary}`.toLocaleLowerCase("ko-KR").includes(normalizedQuery);
      }),
    [classification, collection.items, normalizedQuery, t]
  );

  function reconcileItem(item: NotificationInboxItem) {
    setActive((current) => ({
      ...current,
      items:
        item.status === "archived"
          ? current.items.filter((candidate) => candidate.id !== item.id)
          : replaceOrPrepend(current.items, item),
      unreadCount: unreadAfter(current, item)
    }));
    setArchived((current) => ({
      ...current,
      items:
        item.status === "archived"
          ? replaceOrPrepend(current.items, item)
          : current.items.filter((candidate) => candidate.id !== item.id)
    }));
  }

  async function changeStatus(item: NotificationInboxItem, status: NotificationStatus) {
    await mutation.run(async () => {
      setFeedback(undefined);
      try {
        const result = await updateNotificationStatus(createBrowserApiClient(), item, status, {
          csrfToken: readCsrfCredential()
        });
        reconcileItem(result.data);
        // The unread count in the application shell is rendered on the server.
        router.refresh();
      } catch (error) {
        setFeedback(notificationFailure(error, m));
      }
    });
  }

  async function loadMore() {
    const cursor = collection.nextCursor;
    if (cursor === null) return;
    await mutation.run(async () => {
      try {
        const result = await listNotifications(createBrowserApiClient(), {
          archived: view === "archived",
          cursor,
          limit: 25
        });
        const update = (current: NotificationInbox): NotificationInbox => ({
          ...result.data,
          items: mergeUniqueNotifications(current.items, result.data.items)
        });
        if (view === "active") setActive(update);
        else setArchived(update);
      } catch (error) {
        setFeedback(notificationFailure(error, m));
      }
    });
  }

  function clearFilters() {
    setQuery("");
    setClassification("all");
  }

  function selectView(value: unknown) {
    setView(value as View);
    setFeedback(undefined);
    clearFilters();
  }

  const hasFilters = query !== "" || classification !== "all";

  return {
    active,
    archived,
    changeStatus,
    classification,
    clearFilters,
    collection,
    feedback,
    isFiltering: query !== deferredQuery,
    isPending: mutation.isPending,
    loadMore,
    query,
    selectView,
    setClassification,
    setQuery,
    showFilters: hasFilters || collection.nextCursor !== null || collection.items.length >= FILTERABLE_ITEM_COUNT,
    view,
    visibleItems
  };
}

function replaceOrPrepend(items: readonly NotificationInboxItem[], item: NotificationInboxItem) {
  const found = items.some((candidate) => candidate.id === item.id);
  if (!found) return [item, ...items];
  return items.map((candidate) => {
    if (candidate.id === item.id) return item;
    return candidate;
  });
}

function mergeUniqueNotifications(
  current: readonly NotificationInboxItem[],
  incoming: readonly NotificationInboxItem[]
) {
  const known = new Set(current.map((item) => item.id));
  return [...current, ...incoming.filter((item) => !known.has(item.id))];
}

function unreadAfter(current: NotificationInbox, item: NotificationInboxItem) {
  const previous = current.items.find((candidate) => candidate.id === item.id)?.status;
  const removedUnread = previous === "unread" && item.status !== "unread" ? 1 : 0;
  const addedUnread = previous !== "unread" && item.status === "unread" ? 1 : 0;
  return Math.max(0, current.unreadCount - removedUnread + addedUnread);
}

function notificationFailure(
  error: unknown,
  m: Messages["accountPages"]["notifications"]
): { readonly error: true; readonly text: string } {
  if (error instanceof ApiError && error.code === "COMMIT_OUTCOME_UNKNOWN") {
    return { error: true, text: m.errors.outcomeUnknown };
  }
  if (error instanceof ApiError && (error.status === 412 || error.status === 428)) {
    return { error: true, text: m.errors.conflict };
  }
  return { error: true, text: m.errors.server };
}
