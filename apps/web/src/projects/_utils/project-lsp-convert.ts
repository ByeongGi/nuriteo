/**
 * LSP shapes to Monaco shapes and back. Pure, so the mapping is tested without a browser: the
 * Monaco enums it needs come in as `LspMonacoEnums` (the real `monaco.languages` and
 * `monaco.MarkerSeverity` in the editor, plain objects in tests).
 */
import type * as Monaco from "monaco-editor";
import type {
  CompletionItem,
  CompletionList,
  Diagnostic,
  DocumentSymbol,
  Hover,
  InsertReplaceEdit,
  MarkedString,
  MarkupContent,
  Position,
  Range,
  SymbolInformation,
  TextEdit
} from "vscode-languageserver-protocol";

export interface LspMonacoEnums {
  readonly CompletionItemInsertTextRule: { readonly InsertAsSnippet: number };
  readonly CompletionItemKind: Readonly<Record<string, number | string>>;
  readonly CompletionItemTag: { readonly Deprecated: number };
  readonly MarkerSeverity: {
    readonly Error: number;
    readonly Hint: number;
    readonly Info: number;
    readonly Warning: number;
  };
  readonly SymbolKind: Readonly<Record<string, number | string>>;
}

/** LSP CompletionItemKind 1…25, by the name Monaco's enum also uses. */
const LSP_COMPLETION_KIND_NAMES = [
  "Text",
  "Method",
  "Function",
  "Constructor",
  "Field",
  "Variable",
  "Class",
  "Interface",
  "Module",
  "Property",
  "Unit",
  "Value",
  "Enum",
  "Keyword",
  "Snippet",
  "Color",
  "File",
  "Reference",
  "Folder",
  "EnumMember",
  "Constant",
  "Struct",
  "Event",
  "Operator",
  "TypeParameter"
] as const;

/** LSP SymbolKind 1…26; Monaco's SymbolKind has the same names. */
const LSP_SYMBOL_KIND_NAMES = [
  "File",
  "Module",
  "Namespace",
  "Package",
  "Class",
  "Method",
  "Property",
  "Field",
  "Constructor",
  "Enum",
  "Interface",
  "Function",
  "Variable",
  "Constant",
  "String",
  "Number",
  "Boolean",
  "Array",
  "Object",
  "Key",
  "Null",
  "EnumMember",
  "Struct",
  "Event",
  "Operator",
  "TypeParameter"
] as const;

const LSP_SNIPPET_FORMAT = 2;
const LSP_DEPRECATED_TAG = 1;

export function toMonacoRange(range: Range): Monaco.IRange {
  return {
    endColumn: range.end.character + 1,
    endLineNumber: range.end.line + 1,
    startColumn: range.start.character + 1,
    startLineNumber: range.start.line + 1
  };
}

export function toLspPosition(position: Monaco.IPosition): Position {
  return { character: position.column - 1, line: position.lineNumber - 1 };
}

export function toLspRange(range: Monaco.IRange): Range {
  return {
    end: { character: range.endColumn - 1, line: range.endLineNumber - 1 },
    start: { character: range.startColumn - 1, line: range.startLineNumber - 1 }
  };
}

export function toMonacoCompletionKind(
  kind: number | undefined,
  enums: LspMonacoEnums
): Monaco.languages.CompletionItemKind {
  const name = kind === undefined ? "Text" : (LSP_COMPLETION_KIND_NAMES[kind - 1] ?? "Text");
  const value = enums.CompletionItemKind[name];
  return (typeof value === "number" ? value : enums.CompletionItemKind.Text) as Monaco.languages.CompletionItemKind;
}

export function toMonacoSymbolKind(kind: number, enums: LspMonacoEnums): Monaco.languages.SymbolKind {
  const value = enums.SymbolKind[LSP_SYMBOL_KIND_NAMES[kind - 1] ?? "Variable"];
  return (typeof value === "number" ? value : enums.SymbolKind.Variable) as Monaco.languages.SymbolKind;
}

export function toMonacoMarkdown(
  contents: MarkupContent | MarkedString | readonly MarkedString[]
): Monaco.IMarkdownString[] {
  if (isMarkedStringList(contents)) return contents.flatMap((content) => toMonacoMarkdown(content));
  if (typeof contents === "string") return contents.length === 0 ? [] : [{ value: contents }];
  if ("kind" in contents) {
    if (contents.value.length === 0) return [];
    return [{ value: contents.kind === "markdown" ? contents.value : escapeMarkdown(contents.value) }];
  }
  return [{ value: `\`\`\`${contents.language}\n${contents.value}\n\`\`\`` }];
}

function isMarkedStringList(
  contents: MarkupContent | MarkedString | readonly MarkedString[]
): contents is readonly MarkedString[] {
  return Array.isArray(contents);
}

export function toMonacoHover(hover: Hover | null): Monaco.languages.Hover | null {
  if (hover === null) return null;
  const contents = toMonacoMarkdown(hover.contents);
  if (contents.length === 0) return null;
  return hover.range === undefined ? { contents } : { contents, range: toMonacoRange(hover.range) };
}

export function toMonacoCompletionList(
  result: CompletionList | readonly CompletionItem[] | null,
  defaultRange: Monaco.IRange,
  enums: LspMonacoEnums
): Monaco.languages.CompletionList {
  if (result === null) return { suggestions: [] };
  const items: readonly CompletionItem[] = Array.isArray(result) ? result : (result as CompletionList).items;
  const incomplete = !Array.isArray(result) && (result as CompletionList).isIncomplete;
  return {
    incomplete,
    suggestions: items.map((item) => toMonacoCompletionItem(item, defaultRange, enums))
  };
}

export function toMonacoCompletionItem(
  item: CompletionItem,
  defaultRange: Monaco.IRange,
  enums: LspMonacoEnums
): Monaco.languages.CompletionItem {
  const edit = item.textEdit;
  const suggestion: Monaco.languages.CompletionItem = {
    insertText: edit?.newText ?? item.insertText ?? item.label,
    kind: toMonacoCompletionKind(item.kind, enums),
    label: item.label,
    range: edit === undefined ? defaultRange : completionRange(edit)
  };
  if (item.insertTextFormat === LSP_SNIPPET_FORMAT)
    suggestion.insertTextRules = enums.CompletionItemInsertTextRule.InsertAsSnippet;
  if (item.detail !== undefined) suggestion.detail = item.detail;
  if (item.documentation !== undefined) {
    const [documentation] = toMonacoMarkdown(item.documentation);
    if (documentation !== undefined) suggestion.documentation = documentation;
  }
  if (item.sortText !== undefined) suggestion.sortText = item.sortText;
  if (item.filterText !== undefined) suggestion.filterText = item.filterText;
  if (item.preselect !== undefined) suggestion.preselect = item.preselect;
  if (item.commitCharacters !== undefined) suggestion.commitCharacters = item.commitCharacters;
  if (item.additionalTextEdits !== undefined)
    suggestion.additionalTextEdits = item.additionalTextEdits.map(toMonacoTextEdit);
  if (item.deprecated === true || item.tags?.includes(LSP_DEPRECATED_TAG))
    suggestion.tags = [enums.CompletionItemTag.Deprecated as Monaco.languages.CompletionItemTag];
  return suggestion;
}

function completionRange(edit: TextEdit | InsertReplaceEdit): Monaco.languages.CompletionItemRanges | Monaco.IRange {
  if ("range" in edit) return toMonacoRange(edit.range);
  return { insert: toMonacoRange(edit.insert), replace: toMonacoRange(edit.replace) };
}

export function toMonacoTextEdit(edit: TextEdit): Monaco.languages.TextEdit {
  return { range: toMonacoRange(edit.range), text: edit.newText };
}

export function toMonacoDocumentSymbols(
  result: readonly (DocumentSymbol | SymbolInformation)[] | null,
  enums: LspMonacoEnums
): Monaco.languages.DocumentSymbol[] {
  if (result === null) return [];
  return result.map((symbol) => {
    if ("location" in symbol) {
      const range = toMonacoRange(symbol.location.range);
      return {
        detail: "",
        kind: toMonacoSymbolKind(symbol.kind, enums),
        name: symbol.name,
        range,
        selectionRange: range,
        tags: [],
        ...(symbol.containerName === undefined ? {} : { containerName: symbol.containerName })
      };
    }
    return toMonacoDocumentSymbol(symbol, enums);
  });
}

function toMonacoDocumentSymbol(symbol: DocumentSymbol, enums: LspMonacoEnums): Monaco.languages.DocumentSymbol {
  return {
    children: (symbol.children ?? []).map((child) => toMonacoDocumentSymbol(child, enums)),
    detail: symbol.detail ?? "",
    kind: toMonacoSymbolKind(symbol.kind, enums),
    name: symbol.name,
    range: toMonacoRange(symbol.range),
    selectionRange: toMonacoRange(symbol.selectionRange),
    tags: []
  };
}

export function toMonacoMarker(diagnostic: Diagnostic, enums: LspMonacoEnums): Monaco.editor.IMarkerData {
  const marker: Monaco.editor.IMarkerData = {
    ...toMonacoRange(diagnostic.range),
    message: typeof diagnostic.message === "string" ? diagnostic.message : diagnostic.message.value,
    severity: toMonacoSeverity(diagnostic.severity, enums)
  };
  if (diagnostic.source !== undefined) marker.source = diagnostic.source;
  if (diagnostic.code !== undefined) marker.code = String(diagnostic.code);
  if (diagnostic.tags !== undefined) marker.tags = diagnostic.tags.map((tag) => tag as Monaco.MarkerTag);
  return marker;
}

function toMonacoSeverity(severity: number | undefined, enums: LspMonacoEnums): Monaco.MarkerSeverity {
  if (severity === 2) return enums.MarkerSeverity.Warning as Monaco.MarkerSeverity;
  if (severity === 3) return enums.MarkerSeverity.Info as Monaco.MarkerSeverity;
  if (severity === 4) return enums.MarkerSeverity.Hint as Monaco.MarkerSeverity;
  return enums.MarkerSeverity.Error as Monaco.MarkerSeverity;
}

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!<>|]/gu, "\\$&");
}
