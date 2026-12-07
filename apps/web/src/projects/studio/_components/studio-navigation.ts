"use client";

import { createContext, type ReactNode } from "react";

export interface StudioNavigation {
  readonly back: ReactNode;
  readonly menuLinks: ReactNode;
  readonly projectName: string;
  readonly restoreLink: ReactNode;
}

export const StudioNavigationContext = createContext<StudioNavigation | null>(null);
