import { tv } from "tailwind-variants";

export const examplesStyles = tv({
  slots: {
    toolbar: "grid min-w-0 items-center gap-3 sm:grid-cols-[minmax(14rem,24rem)_auto] sm:justify-between",
    grid: "m-0 grid min-w-0 list-none grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] gap-4 p-0",
    card: "grid min-h-32 content-between gap-6 rounded-xl border border-border bg-surface p-5 text-foreground no-underline transition-colors hover:border-strong-border hover:bg-hover motion-reduce:transition-none",
    cardTitle: "m-0 text-base font-semibold [overflow-wrap:anywhere]",
    cardMeta: "m-0 text-sm text-muted-foreground",
    layout: "grid min-w-0 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]",
    side: "grid min-w-0 gap-6",
    text: "m-0 text-sm leading-relaxed text-muted-foreground [word-break:keep-all]",
    form: "grid min-w-0 gap-4",
    download: "w-fit no-underline",
    preview: "grid min-w-0 gap-4",
    previewIdle: "grid min-h-72 content-center justify-items-center gap-4 rounded-lg bg-subtle p-6 text-center",
    previewIframe: "block h-[min(34rem,70vh)] min-h-80 w-full rounded-lg border border-border bg-white",
    loadingLine: "h-5 w-full max-w-md animate-pulse rounded-md bg-active motion-reduce:animate-none",
    loadingTitle: "h-8 w-48",
    loadingCard: "h-32 animate-pulse rounded-xl border border-border bg-surface motion-reduce:animate-none"
  }
});
