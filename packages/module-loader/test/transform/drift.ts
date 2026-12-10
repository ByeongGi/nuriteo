import { parse } from "../../vendor/es-module-lexer/lexer.js";

export type Drift = {
  readonly lines: number;
  /** Original lines whose text changed. */
  readonly changedLines: number;
  /** Lines whose width changed: columns after the edit shift on these lines only. */
  readonly widthChangedLines: number;
  /** Of those, lines holding no static import specifier; the transform promises none. */
  readonly widthChangedOtherLines: number;
  readonly maxColumnShift: number;
  /** Lines the transform added before the original's last line; must be 0 for line fidelity. */
  readonly lineShift: number;
};

/** Compares an original module with its served form line by line; the served form appends two lines after the original. */
export function measureDrift(original: string, served: string): Drift {
  const before = original.split("\n");
  const after = served.split("\n");
  const [imports] = parse(original);
  const importLines = new Set<number>();
  for (const entry of imports) {
    if (entry.type !== "static" && entry.type !== "reexport-star") continue;
    importLines.add(original.slice(0, entry.start).split("\n").length - 1);
  }
  let changedLines = 0;
  let widthChangedOtherLines = 0;
  let widthChangedLines = 0;
  let maxColumnShift = 0;
  before.forEach((line, at) => {
    const comparable = after[at] ?? "";
    if (comparable === line) return;
    changedLines += 1;
    if (comparable.length !== line.length) {
      widthChangedLines += 1;
      if (!importLines.has(at)) widthChangedOtherLines += 1;
      maxColumnShift = Math.max(maxColumnShift, Math.abs(comparable.length - line.length));
    }
  });
  const lineShift = after.length - before.length - 2;
  return { lines: before.length, changedLines, widthChangedLines, widthChangedOtherLines, maxColumnShift, lineShift };
}
