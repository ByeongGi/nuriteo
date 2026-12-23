/**
 * The small Markdown subset docs/user/ is written in: headings, paragraphs, lists, fenced code,
 * tables, block quotes, and inline code, bold and links. The help pages render these blocks;
 * anything else is kept as plain text rather than interpreted.
 */

export type HelpInline =
  | { readonly kind: "code"; readonly text: string }
  | { readonly kind: "link"; readonly href: string; readonly children: readonly HelpInline[] }
  | { readonly kind: "strong"; readonly children: readonly HelpInline[] }
  | { readonly kind: "text"; readonly text: string };

export type HelpBlock =
  | { readonly kind: "code"; readonly language: string; readonly text: string }
  | { readonly kind: "heading"; readonly id: string; readonly level: 2 | 3; readonly children: readonly HelpInline[] }
  | { readonly kind: "list"; readonly ordered: boolean; readonly items: readonly (readonly HelpInline[])[] }
  | { readonly kind: "paragraph"; readonly children: readonly HelpInline[] }
  | { readonly kind: "quote"; readonly children: readonly HelpInline[] }
  | {
      readonly kind: "table";
      readonly header: readonly (readonly HelpInline[])[];
      readonly rows: readonly (readonly (readonly HelpInline[])[])[];
    };

export interface HelpDocument {
  readonly blocks: readonly HelpBlock[];
  readonly title: string;
}

const FENCE = /^```(\S*)\s*$/u;
const HEADING = /^(#{1,3})\s+(.+)$/u;
const UNORDERED_ITEM = /^[-*]\s+(.*)$/u;
const ORDERED_ITEM = /^\d+\.\s+(.*)$/u;
const TABLE_RULE = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/u;

/** Parses one page. The first `# ` heading is its title and is not repeated in the blocks. */
export function parseHelpMarkdown(source: string): HelpDocument {
  const lines = source.replace(/\r\n?/gu, "\n").split("\n");
  const blocks: HelpBlock[] = [];
  let title = "";
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (line.trim() === "") {
      index += 1;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !/^```\s*$/u.test(lines[index] ?? "")) {
        body.push(lines[index] ?? "");
        index += 1;
      }
      index += 1;
      blocks.push({ kind: "code", language: fence[1] ?? "", text: body.join("\n") });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const text = (heading[2] ?? "").trim();
      const level = (heading[1] ?? "").length;
      if (level === 1) {
        if (title === "") title = plainText(parseHelpInline(text));
      } else {
        blocks.push({
          kind: "heading",
          id: headingId(text),
          level: level === 2 ? 2 : 3,
          children: parseHelpInline(text)
        });
      }
      index += 1;
      continue;
    }

    if (line.startsWith("|") && TABLE_RULE.test(lines[index + 1] ?? "")) {
      const header = tableCells(line);
      const rows: (readonly HelpInline[])[][] = [];
      index += 2;
      while (index < lines.length && (lines[index] ?? "").startsWith("|")) {
        rows.push(tableCells(lines[index] ?? ""));
        index += 1;
      }
      blocks.push({ kind: "table", header, rows });
      continue;
    }

    if (line.startsWith(">")) {
      const quoted: string[] = [];
      while (index < lines.length && (lines[index] ?? "").startsWith(">")) {
        quoted.push((lines[index] ?? "").replace(/^>\s?/u, ""));
        index += 1;
      }
      blocks.push({ kind: "quote", children: parseHelpInline(quoted.join(" ")) });
      continue;
    }

    const ordered = ORDERED_ITEM.test(line);
    if (ordered || UNORDERED_ITEM.test(line)) {
      const pattern = ordered ? ORDERED_ITEM : UNORDERED_ITEM;
      const items: string[] = [];
      while (index < lines.length) {
        const current = lines[index] ?? "";
        const item = pattern.exec(current);
        if (item) {
          items.push(item[1] ?? "");
        } else if (/^\s{2,}\S/u.test(current) && items.length > 0) {
          // A wrapped item continues on an indented line.
          items[items.length - 1] = `${items[items.length - 1]} ${current.trim()}`;
        } else {
          break;
        }
        index += 1;
      }
      blocks.push({ kind: "list", ordered, items: items.map(parseHelpInline) });
      continue;
    }

    const paragraph: string[] = [];
    while (index < lines.length && isParagraphLine(lines[index] ?? "")) {
      paragraph.push((lines[index] ?? "").trim());
      index += 1;
    }
    blocks.push({ kind: "paragraph", children: parseHelpInline(paragraph.join(" ")) });
  }

  return { blocks, title };
}

function isParagraphLine(line: string): boolean {
  return (
    line.trim() !== "" &&
    !FENCE.test(line) &&
    !HEADING.test(line) &&
    !line.startsWith(">") &&
    !line.startsWith("|") &&
    !UNORDERED_ITEM.test(line) &&
    !ORDERED_ITEM.test(line)
  );
}

function tableCells(line: string): (readonly HelpInline[])[] {
  return line
    .trim()
    .replace(/^\|/u, "")
    .replace(/\|$/u, "")
    .split("|")
    .map((cell) => parseHelpInline(cell.trim()));
}

/** Inline code first (its contents are literal), then links and bold. */
export function parseHelpInline(text: string): readonly HelpInline[] {
  const result: HelpInline[] = [];
  let rest = text;
  let plain = "";
  const flush = () => {
    if (plain !== "") result.push({ kind: "text", text: plain });
    plain = "";
  };

  while (rest !== "") {
    // Double backticks hold code that itself contains a backtick, such as `` Ctrl+` ``.
    const code = /^``\s?(.+?)\s?``/u.exec(rest) ?? /^`([^`]+)`/u.exec(rest);
    if (code) {
      flush();
      result.push({ kind: "code", text: code[1] ?? "" });
      rest = rest.slice(code[0].length);
      continue;
    }
    const link = /^\[([^\]]+)\]\(([^)\s]+)\)/u.exec(rest);
    if (link) {
      flush();
      result.push({ kind: "link", href: link[2] ?? "", children: parseHelpInline(link[1] ?? "") });
      rest = rest.slice(link[0].length);
      continue;
    }
    const strong = /^\*\*(.+?)\*\*/u.exec(rest);
    if (strong) {
      flush();
      result.push({ kind: "strong", children: parseHelpInline(strong[1] ?? "") });
      rest = rest.slice(strong[0].length);
      continue;
    }
    plain += rest[0];
    rest = rest.slice(1);
  }
  flush();
  return result;
}

export function plainText(inlines: readonly HelpInline[]): string {
  return inlines
    .map((inline) => (inline.kind === "text" || inline.kind === "code" ? inline.text : plainText(inline.children)))
    .join("");
}

/** A heading's anchor: its text, lowercased, with spaces as hyphens. Korean is kept as is. */
export function headingId(text: string): string {
  return plainText(parseHelpInline(text))
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/gu, "-");
}

/** Every link target in a page, for checking that links between help pages resolve. */
export function helpLinks(document: HelpDocument): readonly string[] {
  const links: string[] = [];
  const visit = (inlines: readonly HelpInline[]) => {
    for (const inline of inlines) {
      if (inline.kind === "link") links.push(inline.href);
      if (inline.kind === "link" || inline.kind === "strong") visit(inline.children);
    }
  };
  for (const block of document.blocks) {
    if (block.kind === "heading" || block.kind === "paragraph" || block.kind === "quote") visit(block.children);
    if (block.kind === "list") block.items.forEach(visit);
    if (block.kind === "table") [block.header, ...block.rows].forEach((row) => row.forEach(visit));
  }
  return links;
}
