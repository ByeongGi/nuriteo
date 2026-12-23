"use client";

import type { ComponentProps } from "react";
import { tv } from "tailwind-variants";

const pageStyles = tv({
  slots: {
    page: "mx-auto grid w-full min-w-0 max-w-[72rem] content-start gap-6 px-8 py-8 outline-none max-[48rem]:px-4 max-[48rem]:py-5",
    form: "grid w-full min-w-0 max-w-[42rem] content-start gap-6"
  }
});

/** Every signed-in screen shares this column, so titles never move between screens. */
function Page({ className, ...props }: ComponentProps<"main">) {
  return (
    <main data-slot="page" id="main-content" tabIndex={-1} className={pageStyles().page({ className })} {...props} />
  );
}

/** Caps the line length of a single-column form inside a page. */
function PageForm({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="page-form" className={pageStyles().form({ className })} {...props} />;
}

export { Page, PageForm };
