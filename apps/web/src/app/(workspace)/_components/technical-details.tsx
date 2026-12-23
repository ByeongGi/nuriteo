"use client";

import {
  CollapsibleContent,
  CollapsibleIndicator,
  CollapsiblePanel,
  CollapsibleRoot,
  CollapsibleTrigger
} from "#src/components/ui/collapsible.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

/** Identifiers that only API users and support need. */
export function TechnicalDetails({
  items
}: Readonly<{ items: readonly { readonly label: string; readonly value: string }[] }>) {
  const t = useMessages();
  return (
    <CollapsibleRoot>
      <CollapsibleTrigger>
        {t.forms.technicalDetails}
        <CollapsibleIndicator />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <CollapsibleContent>
          <dl className="m-0 grid gap-3">
            {items.map((item) => (
              <div className="grid gap-0.5" key={item.label}>
                <dt className="text-xs text-muted-foreground">{item.label}</dt>
                <dd className="m-0 select-all break-all font-mono text-sm text-foreground">{item.value}</dd>
              </div>
            ))}
          </dl>
        </CollapsibleContent>
      </CollapsiblePanel>
    </CollapsibleRoot>
  );
}
