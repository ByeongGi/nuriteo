"use client";

import { createContext, type ReactNode } from "react";

export interface StudioNavigation {
  readonly back: ReactNode;
  /** The same destinations as `back` and `menuLinks`, for the command palette. */
  readonly links: readonly { readonly href: string; readonly label: string }[];
  readonly menuLinks: ReactNode;
  /** Optional "원본: …" line for a Project that was copied from another one. */
  readonly origin?: ReactNode;
  readonly projectName: string;
  readonly restoreLink: ReactNode;
}

export const StudioNavigationContext = createContext<StudioNavigation | null>(null);
