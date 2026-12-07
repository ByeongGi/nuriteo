import { SystemState } from "#src/app/_components/system-state.tsx";
import { buttonVariants } from "#src/components/ui/button.styles.ts";

interface EntryUnavailableProps {
  readonly description: string;
  readonly embedded?: boolean;
  readonly reference?: string | undefined;
  readonly retryHref: string;
  readonly title: string;
}

export function EntryUnavailable({ description, embedded = false, reference, retryHref, title }: EntryUnavailableProps) {
  return (
    <SystemState
      // A client navigation keeps the failed layout, so retrying needs a document request.
      actions={<a className={buttonVariants({ className: "no-underline", variant: "primary" })} href={retryHref}>다시 시도</a>}
      alert
      description={description}
      embedded={embedded}
      reference={reference}
      title={title}
    />
  );
}
