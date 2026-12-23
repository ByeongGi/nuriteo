/**
 * Turns ESLint's lint messages into the editor's markers and edits: positions stay 1-based as both
 * use them, fixes (character offsets) become line/column ranges, and the fixes ESLint offers can be
 * applied together the way its own fixer does, skipping ones that overlap an earlier fix.
 */

export interface EslintFix {
  readonly range: readonly [number, number];
  readonly text: string;
}

/** The fields of ESLint's `LintMessage` the editor uses. */
export interface EslintLintMessage {
  readonly column: number;
  readonly endColumn?: number | undefined;
  readonly endLine?: number | undefined;
  readonly fatal?: boolean | undefined;
  readonly fix?: EslintFix | undefined;
  readonly line: number;
  readonly message: string;
  readonly ruleId: string | null;
  readonly severity: 1 | 2;
  readonly suggestions?: readonly { readonly desc: string; readonly fix: EslintFix }[] | undefined;
}

export interface EditorRange {
  readonly endColumn: number;
  readonly endLineNumber: number;
  readonly startColumn: number;
  readonly startLineNumber: number;
}

export interface EslintMarkerData extends EditorRange {
  /** The rule that reported it, and the rule's documentation when ESLint documents it. */
  readonly code?: { readonly target?: string; readonly value: string } | undefined;
  readonly message: string;
  /** Monaco's MarkerSeverity: 8 error, 4 warning. */
  readonly severity: 4 | 8;
  readonly source: "eslint";
}

export interface EditorTextEdit {
  readonly range: EditorRange;
  readonly text: string;
}

export const MARKER_SEVERITY_ERROR = 8;
export const MARKER_SEVERITY_WARNING = 4;

/** ESLint's documentation page for a core rule; plugin rules have none the editor knows. */
export function eslintRuleUrl(ruleId: string): string | undefined {
  return ruleId.includes("/") ? undefined : `https://eslint.org/docs/latest/rules/${ruleId}`;
}

export function eslintMarker(message: EslintLintMessage, text: string): EslintMarkerData {
  const lines = text.split("\n");
  const startLineNumber = Math.max(1, message.line);
  const startColumn = Math.max(1, message.column);
  let endLineNumber = message.endLine ?? startLineNumber;
  let endColumn = message.endColumn ?? startColumn;
  if (endLineNumber < startLineNumber || (endLineNumber === startLineNumber && endColumn <= startColumn)) {
    // A point: mark to the end of the word there, or one character.
    const lineText = lines[startLineNumber - 1] ?? "";
    const word = /^[\w$]+/u.exec(lineText.slice(startColumn - 1))?.[0].length ?? 1;
    endLineNumber = startLineNumber;
    endColumn = startColumn + word;
  }
  return {
    ...(message.ruleId === null ? {} : { code: ruleCode(message.ruleId) }),
    endColumn,
    endLineNumber,
    message: message.message,
    severity: message.severity === 2 ? MARKER_SEVERITY_ERROR : MARKER_SEVERITY_WARNING,
    source: "eslint",
    startColumn,
    startLineNumber
  };
}

function ruleCode(ruleId: string): { readonly target?: string; readonly value: string } {
  const target = eslintRuleUrl(ruleId);
  return target === undefined ? { value: ruleId } : { target, value: ruleId };
}

/** The 1-based line and column of a character offset. */
export function positionAt(text: string, offset: number): { readonly column: number; readonly lineNumber: number } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  const before = text.slice(0, clamped);
  const lineStart = before.lastIndexOf("\n") + 1;
  return { column: clamped - lineStart + 1, lineNumber: before.split("\n").length };
}

export function fixEdit(text: string, fix: EslintFix): EditorTextEdit {
  const start = positionAt(text, fix.range[0]);
  const end = positionAt(text, fix.range[1]);
  return {
    range: {
      endColumn: end.column,
      endLineNumber: end.lineNumber,
      startColumn: start.column,
      startLineNumber: start.lineNumber
    },
    text: fix.text
  };
}

/** The fixes ESLint's fixer would apply together: in source order, without any that overlaps one before it. */
export function nonOverlappingFixes(fixes: readonly EslintFix[]): readonly EslintFix[] {
  const ordered = fixes.toSorted((left, right) => left.range[0] - right.range[0] || left.range[1] - right.range[1]);
  const kept: EslintFix[] = [];
  let cursor = 0;
  for (const fix of ordered) {
    if (fix.range[0] < cursor) continue;
    kept.push(fix);
    cursor = fix.range[1];
  }
  return kept;
}

export function applyFixes(text: string, fixes: readonly EslintFix[]): string {
  let output = "";
  let cursor = 0;
  for (const fix of nonOverlappingFixes(fixes)) {
    output += text.slice(cursor, fix.range[0]) + fix.text;
    cursor = fix.range[1];
  }
  return output + text.slice(cursor);
}

/** The comment above `line` that turns `ruleId` off there, indented like that line. */
export function disableNextLineEdit(text: string, line: number, ruleId: string): EditorTextEdit {
  const lineText = text.split("\n")[line - 1] ?? "";
  const indentation = /^\s*/u.exec(lineText)?.[0] ?? "";
  return {
    range: { endColumn: 1, endLineNumber: line, startColumn: 1, startLineNumber: line },
    text: `${indentation}// eslint-disable-next-line ${ruleId}\n`
  };
}
