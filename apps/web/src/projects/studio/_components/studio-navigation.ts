"use client";

import { createContext, type ReactNode } from "react";

export interface StudioNavigation {
  readonly back: ReactNode;
  readonly menuLinks: ReactNode;
  /** Optional "원본: …" line for a Project that was copied from another one. */
  readonly origin?: ReactNode;
  readonly projectName: string;
  readonly restoreLink: ReactNode;
}

export const StudioNavigationContext = createContext<StudioNavigation | null>(null);
