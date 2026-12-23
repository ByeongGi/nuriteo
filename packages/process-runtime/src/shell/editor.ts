/**
 * A line editor for a terminal in raw mode: emacs-style keys, history, and tab completion. It
 * redraws the whole input on each change (prompt and text may wrap), so it needs only the cursor
 * movement every xterm-like terminal understands.
 */

/** What the editor reads and writes; `read` returns undefined when a signal interrupted it. */
export type EditorIo = {
  read(): Uint8Array | undefined;
  write(text: string): void;
  columns(): number;
};

export type Completion = { readonly replace: number; readonly candidates: readonly string[] };

/** The result of one `read`: the line, end of input, or ^C. */
export type EditorResult =
  | { readonly kind: "line"; readonly text: string }
  | { readonly kind: "eof" }
  | { readonly kind: "interrupt" };

const decoder = new TextDecoder();

/** Display width of a code point: 2 for East Asian wide and fullwidth forms, 0 for combining marks. */
function charWidth(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  if (code < 0x20 || (code >= 0x7f && code < 0xa0)) return 0;
  if (code >= 0x300 && code <= 0x36f) return 0;
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  )
    return 2;
  return 1;
}

/** The width a prompt occupies: escape sequences and `\x01`/`\x02` markers take none. */
export function visibleWidth(text: string): number {
  let width = 0;
  const stripped = text.replace(/\x01[^\x02]*\x02/g, "").replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g, "");
  for (const char of stripped) width += charWidth(char);
  return width;
}

function width(chars: readonly string[]): number {
  return chars.reduce((sum, char) => sum + charWidth(char), 0);
}

export class LineEditor {
  readonly #io: EditorIo;
  readonly history: string[] = [];
  /** Asked on Tab: the text before the cursor; returns how many chars to replace and the candidates. */
  complete: (before: string) => Completion = () => ({ replace: 0, candidates: [] });
  #chars: string[] = [];
  #cursor = 0;
  #prompt = "";
  /** The row of the cursor, counted from the prompt's first row, after the last draw. */
  #row = 0;
  #pending = new Uint8Array(0);
  #lastKeyTab = false;
  /** A key ^R's search ended on, which the line then handles as typed (readline does the same). */
  #unread: string | undefined;

  constructor(io: EditorIo) {
    this.#io = io;
  }

  /** Redraws after a resize. */
  resized(): void {
    this.#draw();
  }

  read(prompt: string): EditorResult {
    this.#chars = [];
    this.#cursor = 0;
    this.#prompt = prompt;
    this.#row = 0;
    this.#lastKeyTab = false;
    let historyAt = this.history.length;
    let draft = "";
    this.#io.write(prompt);
    for (;;) {
      const key = this.#key();
      if (key === undefined) {
        this.#draw();
        continue;
      }
      const tab = key === "\t";
      switch (key) {
        case "\r":
        case "\n": {
          this.#cursor = this.#chars.length;
          this.#draw();
          this.#io.write("\r\n");
          const text = this.#chars.join("");
          return { kind: "line", text };
        }
        case "\x03":
          this.#cursor = this.#chars.length;
          this.#draw();
          this.#io.write("^C\r\n");
          return { kind: "interrupt" };
        case "\x04":
          if (this.#chars.length === 0) {
            this.#io.write("\r\n");
            return { kind: "eof" };
          }
          this.#chars.splice(this.#cursor, 1);
          break;
        case "\x7f":
        case "\x08":
          if (this.#cursor > 0) {
            this.#chars.splice(this.#cursor - 1, 1);
            this.#cursor -= 1;
          }
          break;
        case "\x1b[3~":
          this.#chars.splice(this.#cursor, 1);
          break;
        case "\x01":
        case "\x1b[H":
        case "\x1bOH":
        case "\x1b[1~":
          this.#cursor = 0;
          break;
        case "\x05":
        case "\x1b[F":
        case "\x1bOF":
        case "\x1b[4~":
          this.#cursor = this.#chars.length;
          break;
        case "\x02":
        case "\x1b[D":
        case "\x1bOD":
          this.#cursor = Math.max(0, this.#cursor - 1);
          break;
        case "\x06":
        case "\x1b[C":
        case "\x1bOC":
          this.#cursor = Math.min(this.#chars.length, this.#cursor + 1);
          break;
        case "\x1bb":
        case "\x1b[1;5D":
        case "\x1b[1;3D":
          this.#cursor = this.#wordStart(this.#cursor);
          break;
        case "\x1bf":
        case "\x1b[1;5C":
        case "\x1b[1;3C":
          this.#cursor = this.#wordEnd(this.#cursor);
          break;
        case "\x0b":
          this.#chars.splice(this.#cursor);
          break;
        case "\x15":
          this.#chars.splice(0, this.#cursor);
          this.#cursor = 0;
          break;
        case "\x17": {
          const start = this.#wordStart(this.#cursor);
          this.#chars.splice(start, this.#cursor - start);
          this.#cursor = start;
          break;
        }
        case "\x1bd": {
          const end = this.#wordEnd(this.#cursor);
          this.#chars.splice(this.#cursor, end - this.#cursor);
          break;
        }
        case "\x0c":
          this.#io.write("\x1b[H\x1b[2J");
          this.#row = 0;
          this.#io.write(this.#prompt);
          break;
        case "\x10":
        case "\x1b[A":
        case "\x1bOA":
          if (historyAt > 0) {
            if (historyAt === this.history.length) draft = this.#chars.join("");
            historyAt -= 1;
            this.#set(this.history[historyAt] ?? "");
          }
          break;
        case "\x0e":
        case "\x1b[B":
        case "\x1bOB":
          if (historyAt < this.history.length) {
            historyAt += 1;
            this.#set(historyAt === this.history.length ? draft : (this.history[historyAt] ?? ""));
          }
          break;
        case "\x12":
          this.#search();
          break;
        case "\t":
          this.#tab();
          break;
        case "\x16": {
          // ^V: the next key goes in as typed, such as a Tab in a `<<-` heredoc line.
          let literal = this.#key();
          while (literal === undefined) literal = this.#key();
          this.#chars.splice(this.#cursor, 0, ...literal);
          this.#cursor += [...literal].length;
          break;
        }
        default:
          if (key.startsWith("\x1b") || [...key].some((char) => char < " ")) break;
          this.#chars.splice(this.#cursor, 0, ...key);
          this.#cursor += [...key].length;
      }
      this.#lastKeyTab = tab;
      this.#draw();
    }
  }

  #set(text: string): void {
    this.#chars = [...text];
    this.#cursor = this.#chars.length;
  }

  #wordStart(from: number): number {
    let at = from;
    while (at > 0 && /\s/.test(this.#chars[at - 1] ?? "")) at -= 1;
    while (at > 0 && !/\s/.test(this.#chars[at - 1] ?? "")) at -= 1;
    return at;
  }

  #wordEnd(from: number): number {
    let at = from;
    while (at < this.#chars.length && /\s/.test(this.#chars[at] ?? "")) at += 1;
    while (at < this.#chars.length && !/\s/.test(this.#chars[at] ?? "")) at += 1;
    return at;
  }

  /**
   * ^R: incremental search back through history; ^G or ^C cancels. Any other key accepts the match
   * and then acts on the line, so Enter runs it and ^A or an arrow starts editing it.
   */
  #search(): void {
    const original = this.#chars.join("");
    const prompt = this.#prompt;
    let query = "";
    let from = this.history.length;
    let found = "";
    for (;;) {
      this.#prompt = `(reverse-i-search)'${query}': `;
      this.#set(found);
      this.#draw();
      const key = this.#key();
      if (key === undefined) continue;
      if (key === "\x07" || key === "\x03") {
        this.#prompt = prompt;
        this.#set(original);
        return;
      }
      if (key === "\x12") from = Math.max(0, from - 1);
      else if (key === "\x7f" || key === "\x08") query = query.slice(0, -1);
      else if (key.length === 1 && key >= " ") query += key;
      else {
        this.#prompt = prompt;
        this.#set(found);
        this.#unread = key;
        return;
      }
      for (let at = Math.min(from, this.history.length) - 1; at >= 0; at -= 1) {
        if ((this.history[at] ?? "").includes(query)) {
          found = this.history[at] ?? "";
          from = at + 1;
          break;
        }
      }
    }
  }

  #tab(): void {
    const before = this.#chars.slice(0, this.#cursor).join("");
    const { replace, candidates } = this.complete(before);
    if (candidates.length === 0) return;
    const word = before.slice(before.length - replace);
    let common = candidates[0] as string;
    for (const candidate of candidates) {
      let at = 0;
      while (at < common.length && common[at] === candidate[at]) at += 1;
      common = common.slice(0, at);
    }
    if (common.length > word.length || candidates.length === 1) {
      const insert = [...common];
      this.#chars.splice(this.#cursor - [...word].length, [...word].length, ...insert);
      this.#cursor += insert.length - [...word].length;
      return;
    }
    if (!this.#lastKeyTab) {
      this.#io.write("\x07");
      return;
    }
    this.#cursor = this.#chars.length;
    this.#draw();
    this.#io.write(`\r\n${this.#columnsOf(candidates)}`);
    this.#row = 0;
    this.#io.write(this.#prompt);
  }

  #columnsOf(candidates: readonly string[]): string {
    const shown = candidates.map((candidate) => candidate.replace(/\\(.)/g, "$1"));
    const cell = Math.max(...shown.map((candidate) => visibleWidth(candidate))) + 2;
    const perRow = Math.max(1, Math.floor(this.#io.columns() / cell));
    const rows = Math.ceil(shown.length / perRow);
    let out = "";
    for (let row = 0; row < rows; row += 1) {
      for (let column = 0; column < perRow; column += 1) {
        const item = shown[column * rows + row];
        if (item !== undefined) out += column === perRow - 1 ? item : item.padEnd(cell);
      }
      out += "\r\n";
    }
    return out;
  }

  /** Clears from the prompt's first row and writes prompt and text, leaving the cursor at its place. */
  #draw(): void {
    const columns = Math.max(1, this.#io.columns());
    const promptWidth = visibleWidth(this.#prompt);
    const total = promptWidth + width(this.#chars);
    const cursorAt = promptWidth + width(this.#chars.slice(0, this.#cursor));
    let out = this.#row > 0 ? `\x1b[${this.#row}A` : "";
    out += `\r${this.#prompt}${this.#chars.join("")}`;
    // A line that ends exactly at the margin leaves the cursor there until something is written.
    if (total > 0 && total % columns === 0) out += " \r";
    out += "\x1b[J";
    const endRow = Math.floor(total / columns);
    const row = Math.floor(cursorAt / columns);
    const column = cursorAt % columns;
    if (endRow > row) out += `\x1b[${endRow - row}A`;
    out += `\r${column > 0 ? `\x1b[${column}C` : ""}`;
    this.#row = row;
    this.#io.write(out);
  }

  /** The next key: one character, or a whole escape sequence. Undefined when a signal interrupted the read. */
  #key(): string | undefined {
    const unread = this.#unread;
    if (unread !== undefined) {
      this.#unread = undefined;
      return unread;
    }
    for (;;) {
      const text = this.#decodable();
      if (text !== undefined) return text;
      const chunk = this.#io.read();
      if (chunk === undefined) return undefined;
      if (chunk.byteLength === 0) return "\x04";
      const joined = new Uint8Array(this.#pending.byteLength + chunk.byteLength);
      joined.set(this.#pending);
      joined.set(chunk, this.#pending.byteLength);
      this.#pending = joined;
    }
  }

  /** Takes one key off the pending bytes when they hold a complete one. */
  #decodable(): string | undefined {
    const bytes = this.#pending;
    if (bytes.byteLength === 0) return undefined;
    const first = bytes[0] as number;
    let length: number;
    if (first === 0x1b) {
      if (bytes.byteLength === 1) {
        length = 1;
      } else if (bytes[1] === 0x5b || bytes[1] === 0x4f) {
        let at = 2;
        while (at < bytes.byteLength && ((bytes[at] as number) < 0x40 || (bytes[at] as number) > 0x7e)) at += 1;
        if (at >= bytes.byteLength) return undefined;
        length = at + 1;
      } else length = 2;
    } else if (first < 0x80) length = 1;
    else if (first >= 0xf0) length = 4;
    else if (first >= 0xe0) length = 3;
    else if (first >= 0xc0) length = 2;
    else length = 1;
    if (bytes.byteLength < length) return undefined;
    this.#pending = bytes.slice(length);
    return decoder.decode(bytes.slice(0, length));
  }
}
