/**
 * The smallest single replacement that turns `before` into `after`: the common prefix and
 * suffix stay, so concurrent edits elsewhere in the file and cursors survive.
 */
export function textReplacement(
  before: string,
  after: string
): { readonly index: number; readonly remove: number; readonly insert: string } | undefined {
  if (before === after) return undefined;
  let start = 0;
  const shorter = Math.min(before.length, after.length);
  while (start < shorter && before.charCodeAt(start) === after.charCodeAt(start)) start += 1;
  let end = 0;
  while (
    end < shorter - start &&
    before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)
  )
    end += 1;
  // Never split a surrogate pair: Yjs counts UTF-16 code units like JavaScript does, but a
  // half pair would be an invalid string in the shared document.
  while (start > 0 && isLowSurrogate(before.charCodeAt(start))) start -= 1;
  while (end > 0 && isHighSurrogate(before.charCodeAt(before.length - end - 1))) end -= 1;
  return { index: start, remove: before.length - start - end, insert: after.slice(start, after.length - end) };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}
