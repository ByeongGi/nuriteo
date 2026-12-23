const C_ESCAPES: Readonly<Record<string, string>> = {
  "\x07": "\\a",
  "\b": "\\b",
  "\f": "\\f",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\v": "\\v"
};

/**
 * gnulib's `quote()` in the C locale, the quoting printf, test and seq use in diagnostics:
 * single quotes, with `\` and `'` backslash-escaped and other unprintable bytes as C escapes.
 * Takes and returns a byte string.
 */
export function localeQuote(text: string): string {
  let body = "";
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (char === "\\" || char === "'") body += `\\${char}`;
    else if (code >= 0x20 && code < 0x7f) body += char;
    else body += C_ESCAPES[char] ?? `\\${code.toString(8).padStart(3, "0")}`;
  }
  return `'${body}'`;
}
