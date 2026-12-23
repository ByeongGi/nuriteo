/**
 * The Markdown/MDX outline: headings as nested document symbols, which Monaco shows in
 * "Go to Symbol" (Ctrl/Cmd+Shift+O), sticky scroll and folding by symbol. Fenced code and
 * front matter are skipped so `# comment` lines inside them are not headings.
 */
import type * as Monaco from "monaco-editor";

export interface MarkdownHeading {
  readonly level: number;
  /** 1-based. */
  readonly line: number;
  readonly text: string;
}

export interface MarkdownSection extends MarkdownHeading {
  /** 1-based, the section's last line (before the next heading of the same or a higher level). */
  readonly endLine: number;
  readonly children: readonly MarkdownSection[];
}

const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/u;
const SETEXT_UNDERLINE = /^ {0,3}(=+|-+)[ \t]*$/u;
const FENCE = /^ {0,3}(`{3,}|~{3,})/u;

export function markdownHeadings(text: string): MarkdownHeading[] {
  const lines = text.split(/\r?\n/u);
  const headings: MarkdownHeading[] = [];
  let fence: string | undefined;
  let start = 0;
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
    if (end > 0) start = end + 1;
  }
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const fenceMatch = FENCE.exec(line);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1] ?? "";
      if (fence === undefined) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      continue;
    }
    if (fence !== undefined) continue;
    const atx = ATX_HEADING.exec(line);
    if (atx !== null) {
      headings.push({ level: atx[1]?.length ?? 1, line: index + 1, text: (atx[2] ?? "").trim() });
      continue;
    }
    const next = lines[index + 1];
    const setext = next === undefined ? null : SETEXT_UNDERLINE.exec(next);
    if (setext !== null && line.trim().length > 0 && !/^ {0,3}(?:[-*+>]|\d+[.)])\s/u.test(line)) {
      headings.push({ level: setext[1]?.startsWith("=") ? 1 : 2, line: index + 1, text: line.trim() });
      index += 1;
    }
  }
  return headings;
}

/** Headings nested by level, each spanning to the line before the next heading at its level or above. */
export function markdownOutline(text: string): MarkdownSection[] {
  const headings = markdownHeadings(text);
  const lineCount = text.split(/\r?\n/u).length;
  const build = (from: number, to: number, endLine: number): MarkdownSection[] => {
    const sections: MarkdownSection[] = [];
    let index = from;
    while (index < to) {
      const heading = headings[index];
      if (heading === undefined) break;
      let next = index + 1;
      while (next < to && (headings[next]?.level ?? 0) > heading.level) next += 1;
      const sectionEnd = next < to ? (headings[next]?.line ?? endLine + 1) - 1 : endLine;
      sections.push({ ...heading, children: build(index + 1, next, sectionEnd), endLine: sectionEnd });
      index = next;
    }
    return sections;
  };
  return build(0, headings.length, lineCount);
}

export function registerMarkdownOutline(monaco: typeof Monaco): Monaco.IDisposable {
  const toSymbol = (model: Monaco.editor.ITextModel, section: MarkdownSection): Monaco.languages.DocumentSymbol => ({
    children: section.children.map((child) => toSymbol(model, child)),
    detail: "",
    kind: monaco.languages.SymbolKind.String,
    name: section.text.length > 0 ? section.text : "#".repeat(section.level),
    range: {
      endColumn: model.getLineMaxColumn(section.endLine),
      endLineNumber: section.endLine,
      startColumn: 1,
      startLineNumber: section.line
    },
    selectionRange: {
      endColumn: model.getLineMaxColumn(section.line),
      endLineNumber: section.line,
      startColumn: 1,
      startLineNumber: section.line
    },
    tags: []
  });
  return monaco.languages.registerDocumentSymbolProvider(["markdown", "mdx"], {
    displayName: "Markdown",
    provideDocumentSymbols: (model) => markdownOutline(model.getValue()).map((section) => toSymbol(model, section))
  });
}
