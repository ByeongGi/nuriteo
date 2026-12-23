import { tv } from "tailwind-variants";

const tokenConsoleStyles = tv({
  slots: {
    secret: "grid gap-4 rounded-xl border-2 border-warning bg-warning-subtle p-5 outline-none max-[48rem]:p-4",
    secretHeading: "grid gap-1",
    secretTitle: "m-0 text-lg font-semibold text-foreground",
    secretDescription: "m-0 text-sm leading-relaxed text-foreground [word-break:keep-all]",
    secretCode:
      "block min-w-0 select-all rounded-md bg-surface p-3 font-mono text-sm text-foreground [overflow-wrap:anywhere]",
    actions: "flex flex-wrap gap-2",
    form: "grid gap-5",
    advanced: "grid gap-0 rounded-none border-0 border-t border-border bg-transparent pt-2",
    advancedTrigger: "px-0",
    advancedSummary: "flex items-center gap-2 text-sm font-normal text-muted-foreground",
    advancedContent: "border-t-0 px-0 pb-0",
    scopes: "m-0 grid min-w-0 grid-cols-2 gap-x-6 gap-y-4 border-0 p-0 max-[42rem]:grid-cols-1",
    toolbar:
      "grid items-center gap-3 border-b border-border px-5 py-4 md:grid-cols-[minmax(14rem,1fr)_auto] max-[48rem]:px-4",
    list: "m-0 grid list-none divide-y divide-border p-0",
    item: "flex min-w-0 flex-wrap items-center justify-between gap-x-6 gap-y-3 px-5 py-4 max-[48rem]:px-4",
    itemCopy: "grid min-w-0 flex-1 basis-64 gap-1",
    itemHeading: "flex min-w-0 flex-wrap items-center gap-2",
    itemTitle: "min-w-0 text-sm font-semibold text-foreground [overflow-wrap:anywhere]",
    itemMeta: "text-sm text-muted-foreground [overflow-wrap:anywhere]"
  }
});

export { tokenConsoleStyles };
