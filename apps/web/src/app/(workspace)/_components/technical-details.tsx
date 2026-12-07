import { CollapsibleContent, CollapsibleIndicator, CollapsiblePanel, CollapsibleRoot, CollapsibleTrigger } from "#src/components/ui/collapsible.tsx";

/** Identifiers that only API users and support need. */
export function TechnicalDetails({ items }: Readonly<{ items: readonly { readonly label: string; readonly value: string }[] }>) {
  return (
    <CollapsibleRoot>
      <CollapsibleTrigger>기술 정보<CollapsibleIndicator>⌄</CollapsibleIndicator></CollapsibleTrigger>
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
