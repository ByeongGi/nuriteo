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

export function ExamplesGallery({ examples }: { readonly examples: readonly PublicPublishedExample[] }) {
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
        <div className={styles.toolbar()} role="group" aria-label="공개 예제 검색 및 필터">
          {showSearch && <SearchField label="예제 검색" value={query} onChange={onQueryChange} placeholder="예제 이름 검색" />}
          {showVisibility && (
            <SegmentedControl
              aria-label="공개 범위"
              className="w-fit max-w-full"
              value={visibility}
              onValueChange={onVisibilityChange}
              options={[
                { value: "all", label: `전체 ${examples.length}` },
                { value: "public", label: `전체 공개 ${visibilityCounts.public}` },
                { value: "unlisted", label: `링크 공개 ${visibilityCounts.unlisted}` }
              ]}
            />
          )}
        </div>
      ) : null}
      <p className="sr-only" aria-live="polite" aria-atomic="true">{isFiltering ? "" : `예제 ${visibleExamples.length}개`}</p>
      {visibleExamples.length === 0 ? (
        <Panel flush>
          <EmptyState title="조건에 맞는 예제가 없습니다" action={<Button onClick={clearFilters}>검색 조건 지우기</Button>}>다른 이름으로 찾아보세요.</EmptyState>
        </Panel>
      ) : (
        <ul className={styles.grid()} aria-label="공개 예제" aria-busy={isFiltering}>
          {visibleExamples.map((example) => <li className="grid" key={example.publicId}><ExampleCard example={example} /></li>)}
        </ul>
      )}
    </>
  );
}
