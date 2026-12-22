/** JSON.parse for a file's text, which keeps a byte order mark as U+FEFF that JSON.parse refuses. */
export function parseJsonText(text: string): unknown {
  return JSON.parse(text.replace(/^\uFEFF/u, ""));
}
