/**
 * The line editor of the Studio terminal when the virtual kernel is off: xterm sends it keys, it
 * returns what to draw and, on Enter, the command to run. Emacs-style keys, history with Up/Down
 * and ^R, Tab completion with a listing on the second Tab, and continuation lines (`> `) while the
 * shell says the command is incomplete, such as an open here-document. It follows the kernel
 * shell's editor (packages/process-runtime/src/shell/editor.ts) and redraws the whole input on
 * each change, so wrapped lines stay right.
 */

export interface TerminalCompletion {
  readonly replace: number;
  readonly candidates: readonly string[];
}

export interface TerminalLineEditorOptions {
  readonly prompt: string;
  readonly continuationPrompt: string;
  columns(): number;
  /** Oldest first. */
  history(): readonly string[];
  complete(before: string): TerminalCompletion;
  /** True when the shell needs more lines before `command` can run. */
  continues(command: string): boolean;
}

export interface TerminalLineEditorResult {
  /** Text to write to the terminal. */
  readonly output: string;
  /** The command Enter submitted; the editor takes no more keys until `resume`. */
  readonly command?: string;
  /** ^L: the caller clears the screen and its stored output, then writes `output`. */
  readonly clearScreen?: boolean;
}

/** How a newline inside a recalled multi-line command shows on its one line. */
const NEWLINE_GLYPH = "↵";

function charWidth(char: string): number {
  if (char === "\n") return 1;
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

/** The columns a prompt takes: escape sequences take none. */
export function visibleWidth(text: string): number {
  let width = 0;
  for (const char of text.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g, "")) width += charWidth(char);
  return width;
}

const width = (chars: readonly string[]): number => chars.reduce((sum, char) => sum + charWidth(char), 0);

/** Splits terminal input into keys: one character, or a whole escape sequence. */
export function terminalKeys(data: string): string[] {
  const keys: string[] = [];
  const chars = [...data];
  for (let at = 0; at < chars.length;) {
    const char = chars[at] as string;
    if (char !== "\x1b" || at + 1 >= chars.length) {
      keys.push(char);
      at += 1;
      continue;
    }
    const next = chars[at + 1] as string;
    if (next === "[" || next === "O") {
      let end = at + 2;
      while (end < chars.length && !/[\x40-\x7e]/.test(chars[end] as string)) end += 1;
      keys.push(chars.slice(at, end + 1).join(""));
      at = end + 1;
      continue;
    }
    keys.push(`\x1b${next}`);
    at += 2;
  }
  return keys;
}

type Search = { query: string; from: number; found: string; original: string };

export class TerminalLineEditor {
  readonly #options: TerminalLineEditorOptions;
  #chars: string[] = [];
  #cursor = 0;
  /** Lines of the command entered so far, before the one being edited. */
  #lines: string[] = [];
  /** Where Up/Down stand in the history; history().length means the line being typed. */
  #historyAt = 0;
  #draft = "";
  #search: Search | undefined;
  #lastKeyTab = false;
  /** The cursor's row, counted from the prompt's first row, after the last draw. */
  #row = 0;
  #busy = false;
  /** Keys that came after Enter in the same input, typed ahead for the next prompt. */
  #typeahead: string[] = [];

  constructor(options: TerminalLineEditorOptions) {
    this.#options = options;
    this.#historyAt = options.history().length;
  }

  /** False while the command Enter submitted runs: keys then belong to the command. */
  get accepting(): boolean {
    return !this.#busy;
  }

  /** A fresh prompt after a command finished, then the keys typed ahead of it. */
  resume(): TerminalLineEditorResult {
    this.#busy = false;
    this.#reset();
    const typed = this.#typeahead;
    this.#typeahead = [];
    const rest = this.#keys(typed);
    return { ...rest, output: this.#options.prompt + rest.output };
  }

  /** Redraws prompt and line, as after the screen was cleared. */
  redraw(): string {
    this.#row = 0;
    return this.#draw();
  }

  feed(data: string): TerminalLineEditorResult {
    const keys = terminalKeys(data);
    // A Tab inside pasted text is text, not a completion request.
    return this.#keys(keys, keys.length > 1);
  }

  #keys(keys: readonly string[], pasted = false): TerminalLineEditorResult {
    let output = "";
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index] as string;
      const result = this.#key(key, pasted);
      output += result.output;
      if (result.command !== undefined) {
        this.#busy = true;
        this.#typeahead = keys.slice(index + 1);
        return { output, command: result.command };
      }
      if (result.clearScreen) return { output: `${output}\x1b[H\x1b[2J\x1b[3J${this.redraw()}`, clearScreen: true };
    }
    return { output };
  }

  #key(key: string, pasted: boolean): TerminalLineEditorResult {
    if (this.#search !== undefined) {
      const searched = this.#searchKey(key);
      if (searched !== undefined) return { output: searched };
    }
    const history = this.#options.history();
    const tab = key === "\t" && !pasted;
    let output = "";
    switch (key) {
      case "\r":
      case "\n":
        return this.#enter();
      case "\x03":
        this.#cursor = this.#chars.length;
        output = `${this.#draw()}^C\r\n`;
        this.#reset();
        return { output: output + this.#options.prompt };
      case "\x04":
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
        return { output: "", clearScreen: true };
      case "\x10":
      case "\x1b[A":
      case "\x1bOA":
        if (this.#historyAt > history.length) this.#historyAt = history.length;
        if (this.#historyAt > 0) {
          if (this.#historyAt === history.length) this.#draft = this.#chars.join("");
          this.#historyAt -= 1;
          this.#set(history[this.#historyAt] ?? "");
        }
        break;
      case "\x0e":
      case "\x1b[B":
      case "\x1bOB":
        if (this.#historyAt < history.length) {
          this.#historyAt += 1;
          this.#set(this.#historyAt === history.length ? this.#draft : (history[this.#historyAt] ?? ""));
        }
        break;
      case "\x12":
        this.#search = { query: "", from: history.length, found: "", original: this.#chars.join("") };
        break;
      case "\t":
        if (tab) {
          output = this.#tab();
          break;
        }
        this.#insert(key);
        break;
      default:
        if (key.startsWith("\x1b") || [...key].some((char) => char < " ")) break;
        this.#insert(key);
    }
    this.#lastKeyTab = tab;
    return { output: output + this.#draw() };
  }

  #insert(text: string): void {
    const chars = [...text];
    this.#chars.splice(this.#cursor, 0, ...chars);
    this.#cursor += chars.length;
  }

  #enter(): TerminalLineEditorResult {
    this.#cursor = this.#chars.length;
    const output = `${this.#draw()}\r\n`;
    const command = [...this.#lines, this.#chars.join("")].join("\n");
    if (command.trim() === "") {
      this.#reset();
      return { output: output + this.#options.prompt };
    }
    if (this.#options.continues(command)) {
      this.#lines.push(this.#chars.join(""));
      this.#chars = [];
      this.#cursor = 0;
      this.#row = 0;
      return { output: output + this.#options.continuationPrompt };
    }
    this.#reset();
    return { output, command };
  }

  /** ^R mode: returns what to draw, or undefined when the key ends the search and acts on the line. */
  #searchKey(key: string): string | undefined {
    const search = this.#search as Search;
    const history = this.#options.history();
    if (key === "\x07" || key === "\x03") {
      this.#search = undefined;
      this.#set(search.original);
      return this.#draw();
    }
    if (key === "\x12") search.from = Math.max(0, search.from - 1);
    else if (key === "\x7f" || key === "\x08") search.query = search.query.slice(0, -1);
    else if ([...key].length === 1 && key >= " ") search.query += key;
    else {
      this.#search = undefined;
      this.#set(search.found);
      return undefined;
    }
    for (let at = Math.min(search.from, history.length) - 1; at >= 0; at -= 1) {
      if ((history[at] ?? "").includes(search.query)) {
        search.found = history[at] ?? "";
        search.from = at + 1;
        break;
      }
    }
    this.#set(search.found);
    return this.#draw();
  }

  #tab(): string {
    const before = this.#chars.slice(0, this.#cursor).join("");
    const { replace, candidates } = this.#options.complete(before);
    if (candidates.length === 0) return "\x07";
    const word = [...before.slice(before.length - replace)];
    let common = candidates[0] as string;
    for (const candidate of candidates) {
      let at = 0;
      while (at < common.length && common[at] === candidate[at]) at += 1;
      common = common.slice(0, at);
    }
    if ([...common].length > word.length || candidates.length === 1) {
      this.#chars.splice(this.#cursor - word.length, word.length, ...common);
      this.#cursor += [...common].length - word.length;
      return "";
    }
    if (!this.#lastKeyTab) return "\x07";
    const cursor = this.#cursor;
    this.#cursor = this.#chars.length;
    const listing = `${this.#draw()}\r\n${this.#columnsOf(candidates)}`;
    this.#cursor = cursor;
    this.#row = 0;
    return listing;
  }

  #columnsOf(candidates: readonly string[]): string {
    const shown = candidates.map((candidate) => candidate.replace(/\\(.)/g, "$1"));
    const cell = Math.max(...shown.map((candidate) => visibleWidth(candidate))) + 2;
    const perRow = Math.max(1, Math.floor(this.#options.columns() / cell));
    const rows = Math.ceil(shown.length / perRow);
    let out = "";
    for (let row = 0; row < rows; row += 1) {
      for (let column = 0; column < perRow; column += 1) {
        const item = shown[column * rows + row];
        if (item !== undefined)
          out += column === perRow - 1 ? item : item + " ".repeat(Math.max(0, cell - visibleWidth(item)));
      }
      out += "\r\n";
    }
    return out;
  }

  #prompt(): string {
    if (this.#search !== undefined) return `(reverse-i-search)'${this.#search.query}': `;
    return this.#lines.length > 0 ? this.#options.continuationPrompt : this.#options.prompt;
  }

  /** Clears from the prompt's first row and writes prompt and text, leaving the cursor at its place. */
  #draw(): string {
    const columns = Math.max(1, this.#options.columns());
    const prompt = this.#prompt();
    const promptWidth = visibleWidth(prompt);
    const total = promptWidth + width(this.#chars);
    const cursorAt = promptWidth + width(this.#chars.slice(0, this.#cursor));
    let out = this.#row > 0 ? `\x1b[${this.#row}A` : "";
    out += `\r${prompt}${this.#chars.join("").replaceAll("\n", NEWLINE_GLYPH)}`;
    // A line that ends exactly at the margin leaves the cursor there until something is written.
    if (total > 0 && total % columns === 0) out += " \r";
    out += "\x1b[J";
    const endRow = Math.floor(total / columns);
    const row = Math.floor(cursorAt / columns);
    const column = cursorAt % columns;
    if (endRow > row) out += `\x1b[${endRow - row}A`;
    out += `\r${column > 0 ? `\x1b[${column}C` : ""}`;
    this.#row = row;
    return out;
  }

  #set(text: string): void {
    this.#chars = [...text];
    this.#cursor = this.#chars.length;
  }

  #reset(): void {
    this.#chars = [];
    this.#cursor = 0;
    this.#lines = [];
    this.#row = 0;
    this.#search = undefined;
    this.#lastKeyTab = false;
    this.#draft = "";
    this.#historyAt = this.#options.history().length;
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
}
