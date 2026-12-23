import { tv } from "tailwind-variants";

export const productEntryStyles = tv({
  slots: {
    page: "grid min-h-dvh content-center justify-items-center gap-6 bg-background px-4 py-10 text-foreground outline-none in-data-[slot=app-shell]:min-h-[80vh]",
    // The application shell and the public header already show the brand.
    brand:
      "inline-flex min-h-10 items-center gap-2.5 text-base font-semibold text-foreground no-underline in-data-[slot=app-shell]:hidden [[data-slot=site-header]~main_&]:hidden",
    brandMark: "grid size-8 place-items-center rounded-md bg-primary text-sm font-bold text-on-primary",
    card: "grid w-full min-w-0 max-w-[28rem] gap-6 rounded-xl border border-border bg-surface p-8 shadow-sm max-[32rem]:p-5",
    header: "grid gap-2",
    title: "m-0 text-xl font-semibold tracking-[-0.02em] text-balance [word-break:keep-all]",
    description: "m-0 text-sm leading-relaxed text-muted-foreground text-pretty [word-break:keep-all]",
    footer:
      "flex w-full max-w-[28rem] flex-wrap items-center justify-center gap-2 text-center text-sm text-muted-foreground",
    loadingLine: "h-4 animate-pulse rounded-md bg-active motion-reduce:animate-none",
    loadingTitle: "h-7 w-1/2",
    loadingBody: "w-full",
    loadingControl: "h-11 w-full"
  }
});
