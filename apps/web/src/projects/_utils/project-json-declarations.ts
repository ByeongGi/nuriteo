/** A type covering every one of `values`; objects merge, as TypeScript widens an array's elements. */
function typeOf(values: readonly unknown[]): string {
  const types = new Set<string>();
  const items: unknown[] = [];
  const objects: Record<string, unknown>[] = [];
  let hasArray = false;
  for (const value of values) {
    if (Array.isArray(value)) {
      hasArray = true;
      for (const item of value) items.push(item);
    } else if (typeof value === "object" && value !== null) objects.push(value as Record<string, unknown>);
    else types.add(value === null ? "null" : typeof value);
  }
  if (hasArray) types.add(items.length === 0 ? "never[]" : `(${typeOf(items)})[]`);
  if (objects.length > 0) {
    const valuesByKey = new Map<string, unknown[]>();
    for (const object of objects) {
      for (const [key, value] of Object.entries(object)) {
        const known = valuesByKey.get(key);
        if (known === undefined) valuesByKey.set(key, [value]);
        else known.push(value);
      }
    }
    const members = [...valuesByKey].map(
      ([key, held]) => `${JSON.stringify(key)}${held.length < objects.length ? "?" : ""}: ${typeOf(held)}`
    );
    types.add(`{ ${members.join("; ")} }`);
  }
  return [...types].join(" | ");
}

/** The declaration TypeScript looks for beside an imported JSON file: `data.json` → `data.d.json.ts`. */
export function jsonDeclarationPath(path: string): string {
  return path.replace(/\.json$/u, ".d.json.ts");
}

/** Types a JSON file's content as `resolveJsonModule` would; a file that does not parse is `any`. */
export function jsonDeclaration(text: string): string {
  let type = "any";
  try {
    type = typeOf([JSON.parse(text.replace(/^\uFEFF/u, ""))]);
  } catch {
    // Its own editor reports the syntax error.
  }
  return `declare const data: ${type};\nexport = data;\n`;
}
