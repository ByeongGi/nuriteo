/**
 * The Studio tour shown the first time a user opens the Studio. Whether it was finished or
 * dismissed is kept per user in this browser's localStorage; the help page can clear it so the
 * tour shows again.
 */

import { ko } from "#src/i18n/messages/ko.ts";
import type { Messages } from "#src/i18n/messages/ko.ts";

export type StudioTourTarget = "files" | "editor" | "terminal" | "preview" | "save";

export interface StudioTourStep {
  readonly target: StudioTourTarget;
}

/** The steps in order; each step's title and text live in the studio dictionary under its target. */
export const STUDIO_TOUR_STEPS: readonly StudioTourStep[] = [
  { target: "files" },
  { target: "editor" },
  { target: "terminal" },
  { target: "preview" },
  { target: "save" }
];

/** A step's title and description in the reader's language. */
export function studioTourCopy(
  target: StudioTourTarget,
  t: Pick<Messages, "studioSession"> = ko
): { readonly description: string; readonly title: string } {
  const copy = t.studioSession.tour;
  return { description: copy[`${target}Description`], title: copy[`${target}Title`] };
}

export const STUDIO_TOUR_STORAGE_PREFIX = "nuriteo:studio-tour:v1:";

/** The storage key for one user. Users sharing a browser each see the tour once. */
export function studioTourStorageKey(userId: string): string {
  return `${STUDIO_TOUR_STORAGE_PREFIX}${userId}`;
}

type TourStorage = Pick<Storage, "getItem" | "removeItem" | "setItem">;

function browserStorage(): TourStorage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    // Storage can be blocked (for example by site settings); the tour then never shows.
    return undefined;
  }
}

/** True when this user has not finished or dismissed the tour in this browser. */
export function shouldShowStudioTour(userId: string, storage: TourStorage | undefined = browserStorage()): boolean {
  if (storage === undefined) return false;
  try {
    return storage.getItem(studioTourStorageKey(userId)) === null;
  } catch {
    return false;
  }
}

export function markStudioTourSeen(userId: string, storage: TourStorage | undefined = browserStorage()): void {
  try {
    storage?.setItem(studioTourStorageKey(userId), "seen");
  } catch {
    // Without storage the tour may show again next time, which is harmless.
  }
}

export function resetStudioTour(userId: string, storage: TourStorage | undefined = browserStorage()): void {
  try {
    storage?.removeItem(studioTourStorageKey(userId));
  } catch {
    // Nothing to reset when storage is unavailable.
  }
}

export interface StudioTourState {
  readonly open: boolean;
  readonly step: number;
}

export type StudioTourAction = "back" | "close" | "next" | "start";

export const CLOSED_STUDIO_TOUR: StudioTourState = { open: false, step: 0 };

/** Moves through the steps; going past the last one closes the tour. */
export function studioTourReducer(state: StudioTourState, action: StudioTourAction): StudioTourState {
  switch (action) {
    case "start":
      return { open: true, step: 0 };
    case "close":
      return CLOSED_STUDIO_TOUR;
    case "back":
      return state.open ? { open: true, step: Math.max(0, state.step - 1) } : state;
    case "next":
      if (!state.open) return state;
      return state.step + 1 >= STUDIO_TOUR_STEPS.length ? CLOSED_STUDIO_TOUR : { open: true, step: state.step + 1 };
  }
}
