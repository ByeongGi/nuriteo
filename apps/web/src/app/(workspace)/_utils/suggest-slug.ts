const SLUG_MAX_LENGTH = 63;

/** Returns an empty string for names without Latin letters or digits, so the person types their own. */
export function suggestSlug(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .slice(0, SLUG_MAX_LENGTH + 1)
    .replace(/^-/u, "")
    .slice(0, SLUG_MAX_LENGTH)
    .replace(/-$/u, "");
}
