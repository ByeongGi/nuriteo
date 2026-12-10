/** How a run is reported, identically by the Chrome guest and by the host Node oracle. */
export type RunError = { readonly name: string; readonly code: unknown; readonly message: string; readonly stack: string; readonly causes: readonly string[] };
export type Outcome = { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: RunError };

export function serialize(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => (typeof item === "function" ? "[function]" : typeof item === "bigint" ? `${item}n` : item)) ?? "undefined";
}

function causes(error: unknown): string[] {
  const found: string[] = [];
  for (let cause = error instanceof Error ? error.cause : undefined; cause instanceof Error && found.length < 10; cause = cause.cause) {
    const code = "code" in cause ? ` [${String(cause.code)}]` : "";
    found.push(`${cause.message}${code}`);
  }
  return found;
}

export function describeError(error: unknown): RunError {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return error instanceof Error
    ? { name: error.name, code, message: error.message, stack: error.stack ?? "", causes: causes(error) }
    : { name: "thrown", code, message: String(error), stack: "", causes: [] };
}

/** Imports an entry and calls its default export, as both sides do. */
export async function runEntry(load: () => Promise<object>): Promise<Outcome> {
  try {
    const namespace = await load();
    const exported: unknown = Reflect.get(namespace, "default");
    return { ok: true, value: serialize(typeof exported === "function" ? await exported() : exported) };
  } catch (error) {
    return { ok: false, error: describeError(error) };
  }
}
