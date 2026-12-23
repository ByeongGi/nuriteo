"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { tv } from "tailwind-variants";

import { AppIcon } from "#src/app/_components/app-icon.tsx";
import type { AppIconName } from "#src/app/_components/app-icon.tsx";

export const appNavigationStyles = tv({
  slots: {
    root: "grid content-start gap-5 [@media(max-height:60rem)]:gap-3",
    section: "grid gap-0.5",
    label: "m-0 px-2.5 pb-1 text-xs font-medium text-subtle-foreground",
    link: "group flex min-h-9 min-w-0 items-center gap-2.5 rounded-md px-2.5 text-sm font-medium text-muted-foreground no-underline transition-colors hover:bg-hover hover:text-foreground aria-[current=page]:bg-active aria-[current=page]:font-semibold aria-[current=page]:text-foreground [@media(max-height:60rem)_and_(min-width:48.0625rem)]:min-h-8 max-[48rem]:min-h-11",
    icon: "size-4 shrink-0 text-subtle-foreground group-aria-[current=page]:text-primary",
    text: "min-w-0 flex-1 truncate",
    badge:
      "grid h-5 min-w-5 shrink-0 place-items-center rounded-full bg-primary px-1.5 text-xs font-semibold text-on-primary"
  }
});

export interface AppNavigationItem {
  readonly href: string;
  readonly icon: AppIconName;
  readonly label: string;
  readonly matches?: readonly string[];
}

export interface AppNavigationSection {
  readonly items: readonly AppNavigationItem[];
  readonly label?: string;
}

function matchLength(pathname: string, item: AppNavigationItem): number {
  return Math.max(
    0,
    ...(item.matches ?? [item.href])
      .filter((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))
      .map((prefix) => prefix.length)
  );
}

export function AppNavigation({
  label,
  sections
}: Readonly<{
  label: string;
  sections: readonly AppNavigationSection[];
}>) {
  const pathname = usePathname();
  const styles = appNavigationStyles();
  const current = sections
    .flatMap((section) => section.items)
    .filter((item) => matchLength(pathname, item) > 0)
    .sort((left, right) => matchLength(pathname, right) - matchLength(pathname, left))[0];

  return (
    <nav aria-label={label} className={styles.root()}>
      {sections.map((section) => (
        <section aria-label={section.label} className={styles.section()} key={section.label ?? section.items[0]?.href}>
          {section.label === undefined ? null : <h2 className={styles.label()}>{section.label}</h2>}
          {section.items.map((item) => (
            <Link
              aria-current={item === current ? "page" : undefined}
              className={styles.link()}
              href={item.href}
              key={item.href}
            >
              <AppIcon className={styles.icon()} name={item.icon} />
              <span className={styles.text()}>{item.label}</span>
            </Link>
          ))}
        </section>
      ))}
    </nav>
  );
}
