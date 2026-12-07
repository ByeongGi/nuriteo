import { tv } from "tailwind-variants";

const identityConnectionsStyles = tv({
  slots: {
    list: "m-0 grid list-none divide-y divide-border p-0",
    item: "flex min-w-0 flex-wrap items-center justify-between gap-4 px-5 py-4 max-[48rem]:px-4",
    copy: "grid min-w-0 gap-0.5",
    name: "text-sm font-semibold text-foreground [overflow-wrap:anywhere]",
    meta: "text-sm text-muted-foreground"
  }
});

export { identityConnectionsStyles };
