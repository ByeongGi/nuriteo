"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { tv } from "tailwind-variants";

import { LanguageSelector } from "#src/components/language-selector.tsx";
import { ThemeSelector } from "#src/components/theme-selector.tsx";
import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { ThemeMode } from "#src/lib/theme.ts";

interface SiteHeaderProps {
  themeMode: ThemeMode;
}

const siteHeaderStyles = tv({
  slots: {
    root: "border-b border-border bg-surface",
    inner: "mx-auto flex min-h-16 w-full max-w-[72rem] items-center justify-between gap-4 px-8 max-[48rem]:px-4",
    brand: "inline-flex min-h-10 items-center gap-2.5 text-sm font-semibold text-foreground no-underline",
    brandName: "max-[30rem]:sr-only",
    mark: "grid size-8 place-items-center rounded-md bg-primary text-sm font-bold text-on-primary",
    actions: "flex items-center gap-2",
    navigation: "flex items-center gap-1",
    link: "px-3 no-underline aria-[current=page]:bg-active"
  }
});

export function SiteHeader({ themeMode }: SiteHeaderProps) {
  const pathname = usePathname();
  const styles = siteHeaderStyles();
  const t = useMessages();
  const isExamples = pathname.startsWith("/examples");

  if (pathname !== "/" && !isExamples) return null;

  return (
    <header className={styles.root()} data-slot="site-header">
      <div className={styles.inner()}>
        <Link className={styles.brand()} href="/" aria-label={t.common.brandHome}>
          <span className={styles.mark()} aria-hidden="true">
            N
          </span>
          <span className={styles.brandName()}>NURITEO</span>
        </Link>
        <div className={styles.actions()}>
          <nav aria-label={t.siteHeader.publicMenu} className={styles.navigation()}>
            <Link
              aria-current={isExamples ? "page" : undefined}
              className={buttonVariants({ className: styles.link(), variant: "ghost" })}
              href="/examples"
            >
              {t.siteHeader.examples}
            </Link>
            <Link className={buttonVariants({ className: styles.link(), variant: "ghost" })} href="/workspaces">
              {t.siteHeader.myWorkspaces}
            </Link>
          </nav>
          <LanguageSelector labelHidden />
          <ThemeSelector initialMode={themeMode} />
        </div>
      </div>
    </header>
  );
}
