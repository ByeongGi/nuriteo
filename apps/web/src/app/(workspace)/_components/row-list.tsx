import Link from "next/link";
import type { ReactNode } from "react";
import { tv } from "tailwind-variants";

const rowListStyles = tv({
  slots: {
    list: "m-0 grid list-none p-0",
    row: "relative flex min-h-16 min-w-0 items-center gap-x-4 gap-y-3 px-5 py-3 max-[48rem]:px-4 [&+&]:border-t [&+&]:border-muted-border",
    mark: "grid size-9 shrink-0 place-items-center rounded-lg bg-selected text-sm font-semibold text-accent-foreground",
    copy: "grid min-w-0 flex-1 gap-0.5",
    heading: "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1",
    name: "min-w-0 break-words text-sm font-semibold text-foreground",
    link: "no-underline outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-focus",
    meta: "min-w-0 break-words text-xs text-muted-foreground",
    end: "relative flex shrink-0 items-center gap-2"
  },
  variants: {
    linked: { true: { row: "transition-colors hover:bg-hover motion-reduce:transition-none" } },
    wide: {
      true: {
        row: "max-[40rem]:flex-wrap",
        copy: "max-[40rem]:basis-full",
        end: "max-[40rem]:w-full max-[40rem]:[&>[data-slot=field]]:flex-1"
      }
    }
  }
});

export function RowList({
  busy = false,
  children,
  label
}: Readonly<{ busy?: boolean; children: ReactNode; label: string }>) {
  return (
    <ul aria-busy={busy} aria-label={label} className={rowListStyles().list()}>
      {children}
    </ul>
  );
}

interface RowProps {
  readonly badges?: ReactNode;
  /** Controls at the end of the row. They stay clickable above the row link. */
  readonly end?: ReactNode;
  /** Makes the whole row one link. */
  readonly link?: { readonly href: string; readonly label?: string } | undefined;
  readonly mark?: ReactNode;
  readonly meta?: ReactNode;
  readonly name: string;
  /** Moves the end controls below the text on narrow screens. */
  readonly wide?: boolean;
}

export function Row({ badges, end, link, mark, meta, name, wide = false }: RowProps) {
  const styles = rowListStyles({ linked: link !== undefined, wide });
  return (
    <li className={styles.row()}>
      {mark === undefined ? null : (
        <span aria-hidden="true" className={styles.mark()}>
          {mark}
        </span>
      )}
      <div className={styles.copy()}>
        <div className={styles.heading()}>
          {link === undefined ? (
            <strong className={styles.name()}>{name}</strong>
          ) : (
            <Link aria-label={link.label} className={styles.name({ className: styles.link() })} href={link.href}>
              {name}
            </Link>
          )}
          {badges}
        </div>
        {meta === undefined ? null : <span className={styles.meta()}>{meta}</span>}
      </div>
      {end === undefined ? null : <div className={styles.end()}>{end}</div>}
    </li>
  );
}
