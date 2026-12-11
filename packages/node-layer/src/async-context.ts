// The async context frame (Node 24's AsyncLocalStorage store) across promise continuations.
//
// V8 keeps the frame per continuation: a reaction records the frame when it is created and runs
// under it. Chrome gives JS no such hook and no AsyncContext (Chrome 158), so this layer does the
// same two things in JS: Promise.prototype.then records the frame and wraps its callbacks, and
// guest source is rewritten so each `await` restores the frame it was entered with. Code the
// rewrite never sees (Node's own lib/, the layer, engine internals) keeps whatever frame the last
// continuation left; Node's timers, nextTick, queueMicrotask and AsyncResource carry theirs in JS.

let frame: unknown;

export const asyncContextFrame = {
  get: (): unknown => frame,
  set(value: unknown): void {
    frame = value;
  }
};

/** What rewritten `await` calls: `__vkA(__vkF(), await x)` puts the frame back and yields the value. */
export const RESTORE_HOOK = "__vkA";
export const CAPTURE_HOOK = "__vkF";

/**
 * Wraps the realm's `then` and installs the hooks rewritten code calls. Runs once per worker,
 * before Node's primordials capture `Promise.prototype.then`, so lib/'s own reactions carry it too.
 */
export function installAsyncContext(): void {
  if (Object.prototype.hasOwnProperty.call(globalThis, CAPTURE_HOOK)) return;
  const nativeThen = Promise.prototype.then;
  const bind = (callback: unknown, captured: unknown): unknown =>
    typeof callback !== "function"
      ? callback
      : function (this: unknown, value: unknown): unknown {
          const prior = frame;
          frame = captured;
          try {
            return Reflect.apply(callback, this, [value]);
          } finally {
            frame = prior;
          }
        };
  const then = {
    then(this: Promise<unknown>, onFulfilled?: unknown, onRejected?: unknown): Promise<unknown> {
      return Reflect.apply(nativeThen, this, [bind(onFulfilled, frame), bind(onRejected, frame)]) as Promise<unknown>;
    }
  }.then;
  Object.defineProperty(Promise.prototype, "then", { value: then, writable: true, configurable: true, enumerable: false });
  const hooks: Record<string, unknown> = {
    [CAPTURE_HOOK]: () => frame,
    [RESTORE_HOOK]: (captured: unknown, value: unknown) => {
      frame = captured;
      return value;
    }
  };
  for (const [name, value] of Object.entries(hooks)) Object.defineProperty(globalThis, name, { value, writable: false, configurable: false, enumerable: false });
}

type Node = {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly await?: boolean;
  readonly body?: Node;
  readonly callee?: Node & { readonly name?: string };
  readonly arguments?: readonly (Node & { readonly value?: unknown })[];
};
export type Parse = (source: string) => Node;
export type FullAncestor = (node: Node, callback: (node: Node, state: unknown, ancestors: readonly Node[]) => void) => void;

/** Inserts `text` at `at`, or replaces up to `end` when it is set. */
type Edit = { readonly at: number; readonly text: string; readonly close: boolean; readonly span: number; readonly end?: number };

/**
 * `source` with each `await x` as `__vkA(__vkF(), await x)` and each `for await` loop putting the
 * frame back at the top of its body and after it; null when there is nothing to rewrite or the
 * source does not parse (the engine then reports its own error). Inserts no line breaks.
 *
 * Code a direct `eval` runs from a string literal is rewritten inside the literal: webpack's
 * `eval-source-map` devtool, which next dev uses for its server bundles, puts every module there.
 */
export function rewriteAwaits(source: string, parse: Parse, walk: FullAncestor): string | null {
  if (!source.includes("await")) return null;
  let program: Node;
  try {
    program = parse(source);
  } catch {
    return null;
  }
  const edits: Edit[] = [];
  const wrap = (node: Node, open: string, close: string): void => {
    edits.push({ at: node.start, text: open, close: false, span: node.end - node.start }, { at: node.end, text: close, close: true, span: node.end - node.start });
  };
  walk(program, (node, _state, ancestors) => {
    if (node.type === "AwaitExpression") wrap(node, `${RESTORE_HOOK}(${CAPTURE_HOOK}(),`, ")");
    const code = node.arguments?.[0];
    if (node.type === "CallExpression" && node.callee?.type === "Identifier" && node.callee.name === "eval" && code?.type === "Literal" && typeof code.value === "string") {
      const rewritten = rewriteAwaits(code.value, parse, walk);
      if (rewritten !== null) edits.push({ at: code.start, end: code.end, text: JSON.stringify(rewritten), close: false, span: 0 });
    }
    if (node.type !== "ForOfStatement" || node.await !== true || node.body === undefined) return;
    let statement = node;
    for (let index = ancestors.length - 2; index >= 0 && ancestors[index]?.type === "LabeledStatement"; index--) statement = ancestors[index] ?? statement;
    wrap(statement, `{const __vkf=${CAPTURE_HOOK}();`, `${RESTORE_HOOK}(__vkf,0);}`);
    wrap(node.body, `{${RESTORE_HOOK}(__vkf,0);`, "}");
  });
  if (edits.length === 0) return null;
  edits.sort((a, b) => a.at - b.at || Number(b.close) - Number(a.close) || (a.close ? a.span - b.span : b.span - a.span));
  let out = "";
  let at = 0;
  for (const edit of edits) {
    out += source.slice(at, edit.at) + edit.text;
    at = edit.end ?? edit.at;
  }
  return out + source.slice(at);
}

/** `rewriteAwaits` with Node's own acorn, parsing as a script (a CommonJS body, vm code, a Function body). */
export function scriptAwaitRewriter(load: (id: string) => unknown): (source: string) => string | null {
  let tools: { parse: Parse; walk: FullAncestor } | undefined;
  return (source) => {
    if (!source.includes("await")) return null;
    if (tools === undefined) {
      const parse = Reflect.get(Object(load("internal/deps/acorn/acorn/dist/acorn")), "parse") as (source: string, options: object) => Node;
      const walk = Reflect.get(Object(load("internal/deps/acorn/acorn-walk/dist/walk")), "fullAncestor") as FullAncestor;
      const options = { ecmaVersion: "latest", sourceType: "script", allowHashBang: true, allowReturnOutsideFunction: true };
      tools = { parse: (text) => parse(text, options), walk };
    }
    return rewriteAwaits(source, tools.parse, tools.walk);
  };
}
