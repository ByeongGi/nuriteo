"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
import { tv } from "tailwind-variants";

const pageTabsStyles = tv({
  slots: {
    root: "flex min-w-0 gap-1 overflow-x-auto border-b border-border [scrollbar-width:none]",
    link: "-mb-px inline-flex min-h-11 shrink-0 items-center border-b-2 border-transparent px-3 text-sm font-medium text-muted-foreground no-underline transition-colors hover:text-foreground focus-visible:outline-offset-[-2px] aria-[current=page]:border-primary aria-[current=page]:font-semibold aria-[current=page]:text-foreground"
  }
});

interface PageTab {
  readonly exact?: boolean;
  readonly href: string;
  readonly label: string;
}

/** Links between sibling screens of one subject. Use Tabs for panels within a screen. */
function PageTabs({ items, label }: Readonly<{ items: readonly PageTab[]; label: string }>) {
  const pathname = usePathname();
  const styles = pageTabsStyles();
  const navigationRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const navigation = navigationRef.current;
    const current = navigation?.querySelector<HTMLElement>("[aria-current=page]");
    if (!navigation || !current) return;
    navigation.scrollLeft =
      current.offsetLeft - navigation.offsetLeft - (navigation.clientWidth - current.offsetWidth) / 2;
  }, [pathname]);

  return (
    <nav ref={navigationRef} aria-label={label} data-slot="page-tabs" className={styles.root()}>
      {items.map((item) => {
        const current = pathname === item.href || (item.exact !== true && pathname.startsWith(`${item.href}/`));
        return (
          <Link aria-current={current ? "page" : undefined} className={styles.link()} href={item.href} key={item.href}>
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}

export { PageTabs };
export type { PageTab };
