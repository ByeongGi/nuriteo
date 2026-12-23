"use client";

import type { PublicPublishedExample } from "@nuriteo/api-client";

import { useExamplesGallery } from "@/app/(public)/examples/_hooks/use-examples-gallery.ts";
import { ExampleCard } from "@/app/(public)/examples/_components/example-card.tsx";
import { examplesStyles } from "@/app/(public)/examples/_components/examples.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { SearchField } from "@/components/ui/search-field.tsx";
import { SegmentedControl } from "@/components/ui/segmented-control.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

export function ExamplesGallery({ examples }: { readonly examples: readonly PublicPublishedExample[] }) {
  const e = useMessages().publicPages.examples;
  const styles = examplesStyles();
  const {
    clearFilters,
    isFiltering,
    onQueryChange,
    onVisibilityChange,
    query,
    showSearch,
    showVisibility,
    visibility,
    visibilityCounts,
    visibleExamples
  } = useExamplesGallery(examples);

  return (
    <>
      {showSearch || showVisibility ? (
        <div className={styles.toolbar()} role="group" aria-label={e.filtersLabel}>
          {showSearch && (
            <SearchField
              label={e.searchLabel}
              value={query}
              onChange={onQueryChange}
              placeholder={e.searchPlaceholder}
            />
          )}
          {showVisibility && (
            <SegmentedControl
              aria-label={e.visibilityLabel}
              className="w-fit max-w-full"
              value={visibility}
              onValueChange={onVisibilityChange}
              options={[
                { value: "all", label: formatMessage(e.visibilityAll, { count: examples.length }) },
                { value: "public", label: formatMessage(e.visibilityPublic, { count: visibilityCounts.public }) },
                { value: "unlisted", label: formatMessage(e.visibilityUnlisted, { count: visibilityCounts.unlisted }) }
              ]}
            />
          )}
        </div>
      ) : null}
      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {isFiltering ? "" : formatMessage(e.resultCount, { count: visibleExamples.length })}
      </p>
      {visibleExamples.length === 0 ? (
        <Panel flush>
          <EmptyState title={e.noMatchTitle} action={<Button onClick={clearFilters}>{e.clearFilters}</Button>}>
            {e.noMatchDescription}
          </EmptyState>
        </Panel>
      ) : (
        <ul className={styles.grid()} aria-label={e.listLabel} aria-busy={isFiltering}>
          {visibleExamples.map((example) => (
            <li className="grid" key={example.publicId}>
              <ExampleCard example={example} />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
