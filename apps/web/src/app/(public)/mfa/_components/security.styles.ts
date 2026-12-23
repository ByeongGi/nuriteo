import { tv } from "tailwind-variants";

const mfaSecurityStyles = tv({
  slots: {
    stack: "grid min-w-0 gap-5",
    text: "m-0 text-sm leading-relaxed text-muted-foreground [word-break:keep-all]",
    steps: "m-0 grid list-none gap-6 p-0",
    step: "grid min-w-0 gap-3",
    stepTitle: "m-0 text-sm font-semibold text-foreground",
    qr: "aspect-square w-full max-w-48 rounded-lg bg-white",
    manual: "grid gap-1 text-sm text-muted-foreground",
    secret:
      "block min-w-0 select-all rounded-md bg-subtle px-3 py-2 font-mono text-sm text-foreground [overflow-wrap:anywhere]",
    form: "grid min-w-0 max-w-[28rem] gap-4",
    code: "text-lg tracking-[0.2em] tabular-nums",
    recoveryList: "m-0 grid list-none grid-cols-2 gap-x-6 gap-y-2 rounded-lg bg-subtle p-4 max-[22rem]:grid-cols-1",
    recoveryCode: "select-all font-mono text-sm text-foreground [overflow-wrap:anywhere]",
    actions: "flex flex-wrap items-center gap-2"
  }
});

export { mfaSecurityStyles };
