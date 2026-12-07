import { tv } from "tailwind-variants";

export const signInStyles = tv({
  slots: {
    oidc: "grid gap-2",
    oidcButton: "min-h-11 w-full min-w-0 whitespace-normal no-underline",
    divider:
      "mt-3 flex items-center gap-3 text-sm text-muted-foreground before:h-px before:flex-1 before:bg-border before:content-[''] after:h-px after:flex-1 after:bg-border after:content-['']",
    form: "m-0 grid gap-4",
    field: "grid gap-1.5",
    label: "text-sm font-medium text-foreground",
    submit: "mt-1 w-full",
    reference: "text-xs [&_code]:select-all [&_code]:font-mono",
    footerLink: "inline-flex min-h-10 items-center px-2 font-medium text-foreground underline-offset-4 hover:underline"
  }
});
