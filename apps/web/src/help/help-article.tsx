import Link from "next/link";
import type { ReactNode } from "react";
import { tv } from "tailwind-variants";

import { resolveHelpHref } from "@/help/help-links.ts";
import type { HelpBlock, HelpInline } from "@/help/help-markdown.ts";

const articleStyles = tv({
  slots: {
    root: "grid min-w-0 gap-4 text-sm leading-relaxed text-foreground",
    h2: "m-0 mt-4 scroll-mt-6 text-lg font-semibold first:mt-0",
    h3: "m-0 mt-2 scroll-mt-6 text-base font-semibold",
    paragraph: "m-0 text-pretty",
    list: "m-0 grid gap-1.5 pl-5",
    quote: "m-0 rounded-md border-l-2 border-primary bg-subtle px-4 py-3 text-muted-foreground",
    pre: "m-0 overflow-x-auto rounded-md bg-subtle px-4 py-3 font-mono text-xs leading-relaxed",
    code: "rounded bg-subtle px-1 py-0.5 font-mono text-[0.85em]",
    link: "font-medium text-primary underline-offset-2 hover:underline",
    tableWrap: "overflow-x-auto rounded-md border border-border",
    table: "w-full border-collapse text-left text-sm",
    th: "border-b border-border bg-subtle px-3 py-2 font-medium whitespace-nowrap",
    td: "border-b border-border px-3 py-2 align-top last:border-b-0"
  }
});

const styles = articleStyles();

/** Renders a help page parsed by help-markdown.ts. */
export function HelpArticle({ blocks }: Readonly<{ blocks: readonly HelpBlock[] }>) {
  return (
    <div className={styles.root()}>
      {blocks.map((block, index) => (
        <HelpBlockView block={block} key={index} />
      ))}
    </div>
  );
}

function HelpBlockView({ block }: Readonly<{ block: HelpBlock }>) {
  switch (block.kind) {
    case "heading":
      return block.level === 2 ? (
        <h2 className={styles.h2()} id={block.id}>
          <Inlines inlines={block.children} />
        </h2>
      ) : (
        <h3 className={styles.h3()} id={block.id}>
          <Inlines inlines={block.children} />
        </h3>
      );
    case "paragraph":
      return (
        <p className={styles.paragraph()}>
          <Inlines inlines={block.children} />
        </p>
      );
    case "quote":
      return (
        <p className={styles.quote()}>
          <Inlines inlines={block.children} />
        </p>
      );
    case "code":
      return (
        <pre className={styles.pre()}>
          <code>{block.text}</code>
        </pre>
      );
    case "list": {
      const items = block.items.map((item, index) => (
        <li key={index}>
          <Inlines inlines={item} />
        </li>
      ));
      return block.ordered ? (
        <ol className={styles.list({ className: "list-decimal" })}>{items}</ol>
      ) : (
        <ul className={styles.list({ className: "list-disc" })}>{items}</ul>
      );
    }
    case "table":
      return (
        <div className={styles.tableWrap()}>
          <table className={styles.table()}>
            <thead>
              <tr>
                {block.header.map((cell, index) => (
                  <th className={styles.th()} key={index} scope="col">
                    <Inlines inlines={cell} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, index) => (
                    <td className={styles.td()} key={index}>
                      <Inlines inlines={cell} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

function Inlines({ inlines }: Readonly<{ inlines: readonly HelpInline[] }>): ReactNode {
  return inlines.map((inline, index) => {
    switch (inline.kind) {
      case "text":
        return inline.text;
      case "code":
        return (
          <code className={styles.code()} key={index}>
            {inline.text}
          </code>
        );
      case "strong":
        return (
          <strong className="font-semibold" key={index}>
            <Inlines inlines={inline.children} />
          </strong>
        );
      case "link": {
        const target = resolveHelpHref(inline.href);
        return target.external ? (
          <a className={styles.link()} href={target.href} key={index} rel="noreferrer" target="_blank">
            <Inlines inlines={inline.children} />
          </a>
        ) : (
          <Link className={styles.link()} href={target.href} key={index}>
            <Inlines inlines={inline.children} />
          </Link>
        );
      }
    }
  });
}
