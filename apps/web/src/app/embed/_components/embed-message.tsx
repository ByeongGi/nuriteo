import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { StudioBootPanel } from "@/projects/studio/_components/studio-boot-panel.tsx";

interface Props {
  readonly actionHref?: string;
  readonly actionLabel?: string;
  readonly description: string;
  readonly title: string;
}

/**
 * A message inside an embed. Links open a new tab: the instance's other pages refuse to be framed
 * by other sites, so navigating inside the iframe would show the browser's error page.
 */
export function EmbedMessage({ actionHref, actionLabel, description, title }: Props) {
  return (
    <main className="flex h-full flex-col" id="main-content">
      <StudioBootPanel heading="h1" title={title}>
        <p>{description}</p>
        {actionHref !== undefined && actionLabel !== undefined ? (
          <a
            className={buttonVariants({ className: "mt-3 justify-self-center no-underline", variant: "primary" })}
            href={actionHref}
            rel="noopener"
            target="_blank"
          >
            {actionLabel}
          </a>
        ) : null}
      </StudioBootPanel>
    </main>
  );
}
