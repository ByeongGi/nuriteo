import assert from "node:assert/strict";

import {
  appendTerminalHistory,
  parseTerminalHistory,
  TERMINAL_HISTORY_LIMIT
} from "../../src/projects/_utils/terminal-history.ts";
import {
  TerminalLineEditor,
  terminalKeys,
  visibleWidth,
  type TerminalCompletion
} from "../../src/projects/_utils/terminal-line-editor.ts";

const PROMPT = "\x1b[1;32m❯\x1b[0m ";

function editor(
  options: {
    history?: string[];
    complete?: (before: string) => TerminalCompletion;
    continues?: (command: string) => boolean;
    columns?: number;
  } = {}
): TerminalLineEditor {
  const history = options.history ?? [];
  const created = new TerminalLineEditor({
    prompt: PROMPT,
    continuationPrompt: "> ",
    columns: () => options.columns ?? 80,
    history: () => history,
    complete: options.complete ?? (() => ({ replace: 0, candidates: [] })),
    continues: options.continues ?? (() => false)
  });
  assert.equal(created.resume().output, PROMPT);
  return created;
}

/** Types each key on its own, as a person does (a multi-key chunk counts as a paste). */
function type(target: TerminalLineEditor, keys: readonly string[]): { output: string; command?: string } {
  let output = "";
  for (const key of keys) {
    const result = target.feed(key);
    output += result.output;
    if (result.command !== undefined) return { output, command: result.command };
  }
  return { output };
}

const chars = (text: string): string[] => [...text];

assert.deepEqual(terminalKeys("a\x1b[A\x1bOB\x1bb\x1b[1;5C한"), ["a", "\x1b[A", "\x1bOB", "\x1bb", "\x1b[1;5C", "한"]);
assert.equal(visibleWidth(PROMPT), 2);
assert.equal(visibleWidth("한글"), 4);

// Line editing: cursor keys, ^A, ^E, ^W, ^U, ^K, Delete.
const edit = editor();
assert.equal(
  type(edit, [
    ...chars("echo abc"),
    "\x1b[D",
    "\x1b[D",
    "X",
    "\x05",
    "Z",
    "\x01",
    "\x1b[C",
    "\x1b[C",
    "\x1b[C",
    "\x1b[C",
    "\x1b[C",
    "Q",
    "\r"
  ]).command,
  "echo QaXbcZ"
);
edit.resume();
assert.equal(
  type(edit, [...chars("echo one two three"), "\x17", "\x17", ...chars("four"), "\r"]).command,
  "echo one four"
);
edit.resume();
assert.equal(
  type(edit, [...chars("junk"), "\x15", ...chars("echo kept tail"), "\x1bb", "\x0b", "\x7f", "\r"]).command,
  "echo kept"
);
edit.resume();
assert.equal(type(edit, [...chars("echo xy"), "\x1b[D", "\x1b[D", "\x1b[3~", "\r"]).command, "echo y");
edit.resume();
const interrupted = type(edit, [...chars("partial"), "\x03"]);
assert.equal(interrupted.command, undefined);
assert.ok(interrupted.output.endsWith(`^C\r\n${PROMPT}`));
assert.equal(type(edit, [...chars("echo after"), "\r"]).command, "echo after", "^C leaves an empty line");
edit.resume();
assert.equal(edit.feed("\x0c").clearScreen, true);

// History: Up/Down with the typed draft kept, ^P/^N, and ^R search.
const history = ["npm run dev", "ls src", "npm test"];
const recall = editor({ history });
assert.equal(type(recall, ["\x1b[A", "\x1b[A", "\r"]).command, "ls src");
recall.resume();
assert.equal(type(recall, [...chars("draft"), "\x10", "\x0e", "\r"]).command, "draft");
recall.resume();
assert.equal(
  type(recall, ["\x1b[A", "\x1b[A", "\x1b[A", "\x1b[A", "\x1b[B", "\r"]).command,
  "ls src",
  "Up stops at the oldest entry"
);
recall.resume();
const searched = type(recall, ["\x12", ...chars("npm")]);
assert.match(searched.output, /\(reverse-i-search\)'npm': npm test/);
assert.equal(type(recall, ["\x12", "\r"]).command, "npm run dev", "^R again goes further back; Enter runs the match");
recall.resume();
assert.equal(
  type(recall, ["\x12", ...chars("ls"), "\x05", ...chars(" -la"), "\r"]).command,
  "ls src -la",
  "an edit key accepts the match and edits it"
);
recall.resume();
assert.equal(
  type(recall, [...chars("mine"), "\x12", ...chars("npm"), "\x07", "\r"]).command,
  "mine",
  "^G cancels the search"
);

// Tab completion: a lone match, a common prefix, then a listing on the second Tab.
const complete = (before: string): TerminalCompletion => {
  if (before.endsWith("npm run d")) return { replace: 1, candidates: ["dev "] };
  if (before.endsWith("npm run b")) return { replace: 1, candidates: ["build:server", "build:web"] };
  if (before.endsWith("npm run build:")) return { replace: 6, candidates: ["build:server", "build:web"] };
  if (before.endsWith("cat s")) return { replace: 1, candidates: ["src/"] };
  return { replace: 0, candidates: [] };
};
const tab = editor({ complete });
assert.equal(type(tab, [...chars("npm run d"), "\t", "\r"]).command, "npm run dev ");
tab.resume();
assert.equal(type(tab, [...chars("cat s"), "\t", "\r"]).command, "cat src/", "a directory completes with /");
tab.resume();
const ambiguous = type(tab, [...chars("npm run b"), "\t"]);
assert.equal(ambiguous.command, undefined);
const listed = type(tab, ["\t"]);
assert.match(listed.output, /build:server {2}build:web *\r\n/);
assert.equal(type(tab, [...chars("web"), "\r"]).command, "npm run build:web");
tab.resume();
type(tab, chars("x"));
assert.equal(tab.feed("\t").output.startsWith("\x07"), true, "no candidates rings the bell");
tab.feed("\x15");
assert.equal(tab.feed("printf 'a\tb'\r").command, "printf 'a\tb'", "a Tab in pasted text stays text");

// Continuation lines while the shell says the command is incomplete, as for a here-document.
const continues = (command: string): boolean => /<<-?EOF/.test(command) && !/\n\t*EOF$/.test(command);
const heredoc = editor({ continues });
const opened = type(heredoc, [...chars("cat <<EOF"), "\r"]);
assert.equal(opened.command, undefined);
assert.ok(opened.output.endsWith("\r\n> "));
type(heredoc, [...chars("hello $NAME"), "\r"]);
assert.equal(type(heredoc, [...chars("EOF"), "\r"]).command, "cat <<EOF\nhello $NAME\nEOF");
const pasted = editor({ continues }).feed("cat <<-EOF\n\tindented\n\tEOF\n");
assert.equal(pasted.command, "cat <<-EOF\n\tindented\n\tEOF", "a pasted here-document keeps its tabs");

// Keys typed after Enter wait for the next prompt; the editor takes none while a command runs.
const ahead = editor();
const first = ahead.feed("echo a\recho b\r");
assert.equal(first.command, "echo a");
assert.equal(ahead.accepting, false);
const second = ahead.resume();
assert.ok(second.output.startsWith(PROMPT));
assert.equal(second.command, "echo b");

// A long line wraps: the redraw moves back up to the prompt's row.
const wrapped = editor({ columns: 10 });
type(wrapped, chars("echo 0123456789"));
assert.match(type(wrapped, ["\x01"]).output, /^\x1b\[1A\r/);

// History storage: an earlier copy moves to the end, blanks are dropped, the list is bounded.
assert.deepEqual(appendTerminalHistory(["ls", "pwd"], "ls"), ["pwd", "ls"]);
assert.deepEqual(appendTerminalHistory(["ls"], "   "), ["ls"]);
assert.equal(
  appendTerminalHistory(
    Array.from({ length: TERMINAL_HISTORY_LIMIT }, (_, index) => `echo ${index}`),
    "last"
  ).length,
  TERMINAL_HISTORY_LIMIT
);
assert.deepEqual(parseTerminalHistory('["ls", 3, "", "pwd"]'), ["ls", "pwd"]);
assert.deepEqual(parseTerminalHistory("not json"), []);
assert.deepEqual(parseTerminalHistory(null), []);

console.log("studio terminal line editor ok");
