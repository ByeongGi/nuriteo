import { ko } from "../../src/i18n/messages/ko.ts";

/**
 * Source contracts were written against Korean literals. Once a component reads its text from the
 * dictionary, this puts the Korean text back in place of each key it reads (`t.shell.menu`, or an
 * alias such as `const h = t.studio.header` then `h.preview`), so a contract still checks that the
 * component shows that sentence, not merely that the sentence exists somewhere.
 */
export function localizeSource(source: string): string {
  const roots = new Map<string, readonly string[]>([["t", []]]);
  for (const match of source.matchAll(/const (\w+) = (?:t|useMessages\(\)|\(await getMessages\(\)\))((?:\.\w+)+);/gu)) {
    const [, alias = "", path = ""] = match;
    roots.set(alias, path.slice(1).split("."));
  }
  const aliases = [...roots.keys()].join("|");
  const reference = `(?<![\\w.])(${aliases})((?:\\.\\w+)+)`;
  const resolve = (alias: string, path: string) => lookup([...(roots.get(alias) ?? []), ...path.slice(1).split(".")]);
  return (
    source
      // label={t.signIn.email} reads as label="이메일", the way the literal was written.
      .replace(new RegExp(`=\\{${reference}\\}`, "gu"), (match, alias: string, path: string) => {
        const value = resolve(alias, path);
        return value === undefined ? match : `="${value}"`;
      })
      // >{t.shell.menu}< reads as >메뉴<.
      .replace(
        new RegExp(`\\{${reference}\\}`, "gu"),
        (match, alias: string, path: string) => resolve(alias, path) ?? match
      )
      .replace(new RegExp(reference, "gu"), (match, alias: string, path: string) => {
        const value = resolve(alias, path);
        return value === undefined ? match : JSON.stringify(value);
      })
  );
}

function lookup(path: readonly string[]): string | undefined {
  let node: unknown = ko;
  for (const key of path) {
    if (node === null || typeof node !== "object" || !(key in node)) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return typeof node === "string" ? node : undefined;
}
