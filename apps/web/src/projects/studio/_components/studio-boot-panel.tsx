import type { ReactNode } from "react";
import { tv } from "tailwind-variants";

const bootPanelStyles = tv({
  slots: {
    root: "grid min-h-0 flex-1 place-content-center justify-items-center gap-3 overflow-auto bg-background p-6 text-center",
    title: "m-0 text-lg font-semibold text-foreground",
    body: "grid max-w-lg gap-1 text-balance break-keep text-sm leading-relaxed text-muted-foreground [&_p]:m-0",
    spinner: "mb-1 size-8 animate-spin rounded-full border-2 border-border border-t-primary motion-reduce:animate-none"
  }
});

interface Props {
  readonly busy?: boolean;
  readonly children?: ReactNode;
  readonly heading?: "h1" | "h2";
  readonly title: string;
}

export function StudioBootPanel({ busy = false, children, heading: Heading = "h2", title }: Props) {
  const styles = bootPanelStyles();
  return (
    <div className={styles.root()} aria-busy={busy}>
      {busy ? <span className={styles.spinner()} aria-hidden="true" /> : null}
      <Heading className={styles.title()}>{title}</Heading>
      <div className={styles.body()}>{children}</div>
    </div>
  );
}
