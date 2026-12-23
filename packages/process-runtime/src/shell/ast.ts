/**
 * The shell's syntax tree (XCU 2.9 and 2.10). Plain data: a child shell receives the node it must
 * run as JSON, since there is no fork to hand it a copy of this process.
 */

/** One piece of a word. `quoted` marks text that came from inside quotes or after a backslash. */
export type WordPart =
  | { readonly kind: "text"; readonly text: string; readonly quoted: boolean }
  /** `"..."`: its parts are quoted; it keeps an empty word a field, and `"$@"` its own semantics. */
  | { readonly kind: "dquote"; readonly parts: readonly WordPart[] }
  /** `$name` or `${name op arg}`; `replacement` is the bash `${name/pattern/replacement}` part. */
  | {
      readonly kind: "param";
      readonly name: string;
      readonly op?: ParamOp;
      readonly arg?: Word;
      readonly replacement?: Word;
    }
  /** `${#name}`. */
  | { readonly kind: "length"; readonly name: string }
  | { readonly kind: "command"; readonly body: List }
  | { readonly kind: "arith"; readonly expr: Word }
  /** `~` or `~user` at the start of a word or an assignment value segment. */
  | { readonly kind: "tilde"; readonly user: string };

export type Word = readonly WordPart[];

/**
 * Parameter expansion operators. `:` variants also treat an empty value as unset. The bash forms
 * (`/`, `//`, `^^`, `,,`, `:off:len`) parse only in bash mode.
 */
export type ParamOp =
  | "-"
  | ":-"
  | "="
  | ":="
  | "?"
  | ":?"
  | "+"
  | ":+"
  | "#"
  | "##"
  | "%"
  | "%%"
  | "/"
  | "//"
  | "/#"
  | "/%"
  | "^^"
  | "^"
  | ",,"
  | ","
  /** `${name:offset[:length]}`: `arg` is the offset expression, `replacement` the length. */
  | "substring";

export type RedirOp = "<" | ">" | ">>" | ">|" | "<>" | "<&" | ">&" | "<<" | "<<-" | "<<<" | "&>" | "&>>";

export type Redirect = {
  /** The descriptor redirected; undefined means the operator's default (0 for input, 1 for output). */
  readonly fd: number | undefined;
  readonly op: RedirOp;
  /** The file, descriptor or here-string word; for a here-document its expanded or literal body. */
  readonly target: Word;
  /** A here-document's body is expanded unless its delimiter was quoted. */
  readonly heredoc?: { readonly expand: boolean };
};

export type Assignment = { readonly name: string; readonly value: Word; readonly append?: boolean };

export type Simple = {
  readonly kind: "simple";
  readonly line: number;
  readonly assignments: readonly Assignment[];
  readonly words: readonly Word[];
  readonly redirects: readonly Redirect[];
};

export type CaseItem = { readonly patterns: readonly Word[]; readonly body: List; readonly fallthrough: boolean };

/** Commands that take trailing redirections as a whole (XCU 2.9.4). */
export type Compound =
  | { readonly kind: "subshell"; readonly line: number; readonly body: List; readonly redirects: readonly Redirect[] }
  | { readonly kind: "group"; readonly line: number; readonly body: List; readonly redirects: readonly Redirect[] }
  | {
      readonly kind: "if";
      readonly line: number;
      readonly clauses: readonly { readonly test: List; readonly body: List }[];
      readonly otherwise?: List;
      readonly redirects: readonly Redirect[];
    }
  | {
      readonly kind: "loop";
      readonly line: number;
      readonly until: boolean;
      readonly test: List;
      readonly body: List;
      readonly redirects: readonly Redirect[];
    }
  | {
      readonly kind: "for";
      readonly line: number;
      readonly name: string;
      readonly items?: readonly Word[];
      readonly body: List;
      readonly redirects: readonly Redirect[];
    }
  | {
      readonly kind: "case";
      readonly line: number;
      readonly word: Word;
      readonly items: readonly CaseItem[];
      readonly redirects: readonly Redirect[];
    }
  /** bash `[[ ... ]]`. */
  | { readonly kind: "cond"; readonly line: number; readonly expr: CondExpr; readonly redirects: readonly Redirect[] }
  /** bash `(( ... ))`. */
  | { readonly kind: "arithcmd"; readonly line: number; readonly expr: Word; readonly redirects: readonly Redirect[] };

export type FunctionDef = {
  readonly kind: "function";
  readonly line: number;
  readonly name: string;
  readonly body: Compound;
};

export type Command = Simple | Compound | FunctionDef;

export type Pipeline = { readonly bang: boolean; readonly commands: readonly Command[] };

export type AndOr = {
  readonly first: Pipeline;
  readonly rest: readonly { readonly op: "&&" | "||"; readonly pipeline: Pipeline }[];
};

export type ListItem = { readonly andOr: AndOr; readonly async: boolean };

export type List = readonly ListItem[];

/** bash `[[ ]]` expressions. */
export type CondExpr =
  | { readonly kind: "not"; readonly expr: CondExpr }
  | { readonly kind: "and" | "or"; readonly left: CondExpr; readonly right: CondExpr }
  | { readonly kind: "unary"; readonly op: string; readonly arg: Word }
  | { readonly kind: "binary"; readonly op: string; readonly left: Word; readonly right: Word }
  | { readonly kind: "word"; readonly arg: Word };
