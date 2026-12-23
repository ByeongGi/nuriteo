import { tv } from "tailwind-variants";

export const homeEntryStyles = tv({
  slots: {
    page: "bg-background text-foreground outline-none",
    inner: "mx-auto grid w-full max-w-[72rem] gap-20 px-8 py-20 max-[48rem]:gap-12 max-[48rem]:px-4 max-[48rem]:py-10",
    hero: "grid items-center gap-12 lg:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)]",
    copy: "grid max-w-[34rem] gap-5",
    title:
      "m-0 text-[clamp(2.25rem,5vw,3.5rem)] font-semibold leading-[1.12] tracking-[-0.045em] text-balance [word-break:keep-all]",
    lead: "m-0 text-base leading-relaxed text-muted-foreground text-pretty [word-break:keep-all]",
    actions: "mt-2 flex flex-wrap items-center gap-3 max-[30rem]:grid",
    action: "no-underline",
    product:
      "m-0 min-w-0 overflow-hidden rounded-xl border border-[var(--n-color-studio-border)] bg-[var(--n-color-studio-canvas)] text-xs text-[var(--n-color-studio-fg-muted)] shadow-lg",
    productBar:
      "flex min-h-11 items-center justify-between gap-3 border-b border-[var(--n-color-studio-border)] bg-[var(--n-color-studio-surface)] px-4",
    productName: "font-medium text-[var(--n-color-studio-fg)]",
    productBody: "grid min-h-[17rem] grid-cols-[9.5rem_minmax(0,1fr)] max-[38rem]:grid-cols-1",
    explorer:
      "grid content-start gap-0.5 border-r border-[var(--n-color-studio-border)] bg-[var(--n-color-studio-surface)] p-2 max-[38rem]:hidden",
    file: "flex min-h-8 items-center rounded-md px-2.5",
    activeFile: "bg-[var(--n-color-studio-selected)] text-[var(--n-color-studio-fg)]",
    code: "grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-4 overflow-hidden p-5 font-mono leading-7 max-[38rem]:p-4",
    lineNumbers: "select-none text-right text-[var(--n-color-studio-line-number)]",
    codeText: "whitespace-pre text-[var(--n-color-studio-fg)]",
    codeKeyword: "text-[var(--n-color-studio-syntax-keyword)]",
    codeString: "text-[var(--n-color-studio-syntax-string)]",
    preview:
      "flex items-center justify-between gap-4 border-t border-[var(--n-color-studio-border)] bg-[var(--n-color-studio-surface)] px-4 py-3",
    previewStatus:
      "flex items-center gap-2 text-[var(--n-color-studio-success)] before:size-2 before:rounded-full before:bg-current before:content-['']",
    previewResult: "rounded-md bg-primary px-3 py-1.5 font-medium text-on-primary",
    features: "m-0 grid list-none gap-8 border-t border-border p-0 pt-10 md:grid-cols-3",
    feature: "grid content-start gap-1.5",
    featureTitle: "m-0 text-base font-semibold",
    featureDescription: "m-0 text-sm leading-relaxed text-muted-foreground text-pretty [word-break:keep-all]"
  }
});
