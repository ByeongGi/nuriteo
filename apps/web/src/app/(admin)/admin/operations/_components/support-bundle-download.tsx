"use client";

import type { AdminSupportBundlePreview } from "@nuriteo/api-client";

import { ConsoleFeedback } from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { useSupportBundleDownload } from "#src/app/(admin)/admin/operations/_hooks/use-support-bundle-download.ts";
import { formatBytes } from "#src/app/(admin)/admin/operations/_utils/format.ts";
import { Button } from "#src/components/ui/button.tsx";
import {
  CollapsibleContent,
  CollapsibleIndicator,
  CollapsiblePanel,
  CollapsibleRoot,
  CollapsibleTrigger
} from "#src/components/ui/collapsible.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

export function SupportBundleDownload({ preview }: { readonly preview: AdminSupportBundlePreview }) {
  const t = useMessages();
  const copy = t.admin.operations.supportBundle;
  const { download, state } = useSupportBundleDownload(preview);

  return (
    <Panel
      title={copy.title}
      description={copy.description}
      actions={
        <Button type="button" disabled={state === "working"} onClick={() => void download()}>
          {state === "working" ? copy.preparing : copy.download}
        </Button>
      }
    >
      {state === "failed" ? <ConsoleFeedback error>{copy.failed}</ConsoleFeedback> : null}
      <CollapsibleRoot className="rounded-none border-0 bg-transparent">
        <CollapsibleTrigger className="w-fit justify-start px-0 font-medium hover:bg-transparent hover:underline">
          {copy.showContents}
          <CollapsibleIndicator />
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <CollapsibleContent className="grid gap-x-6 gap-y-4 border-t-0 px-0 pb-0 md:grid-cols-2">
            <ItemList items={preview.includes} title={copy.includes} />
            <ItemList items={preview.excludes} title={copy.excludes} />
            <p className="m-0 md:col-span-2">
              {formatMessage(copy.maximum, { size: formatBytes(preview.maximumBytes, t) })}
            </p>
          </CollapsibleContent>
        </CollapsiblePanel>
      </CollapsibleRoot>
    </Panel>
  );
}

function ItemList({ items, title }: { readonly items: readonly string[]; readonly title: string }) {
  const labels: Readonly<Record<string, string>> = useMessages().admin.operations.supportBundle.items;
  return (
    <div className="grid content-start gap-2">
      <h3 className="m-0 text-sm font-semibold text-foreground">{title}</h3>
      <ul className="m-0 grid list-disc gap-1 pl-5">
        {items.map((item) => (
          <li key={item}>{Object.hasOwn(labels, item) ? labels[item] : item}</li>
        ))}
      </ul>
    </div>
  );
}
