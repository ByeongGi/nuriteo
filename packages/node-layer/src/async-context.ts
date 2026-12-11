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

/** The text the rewrite inserts, by the index a plan step names. */
const PIECES = [`${RESTORE_HOOK}(${CAPTURE_HOOK}(),`, ")", `{const __vkf=${CAPTURE_HOOK}();`, `${RESTORE_HOOK}(__vkf,0);}`, `{${RESTORE_HOOK}(__vkf,0);`, "}"] as const;
const [AWAIT_OPEN, AWAIT_CLOSE, LOOP_OPEN, LOOP_CLOSE, BODY_OPEN, BODY_CLOSE] = [0, 1, 2, 3, 4, 5] as const;

/**
 * The rewrite of one source as data, in source order: `[at, piece]` inserts `PIECES[piece]` at
 * `at`; `[at, end, inner]` replaces the JSON string literal `source[at, end)` with its value
 * rewritten by `inner`; `[at, end, text]` replaces it with `text`, for a literal JSON cannot read.
 */
export type AwaitPlan = readonly PlanStep[];
type PlanStep = readonly [at: number, piece: number] | readonly [at: number, end: number, inner: AwaitPlan] | readonly [at: number, end: number, text: string];

type Edit = { readonly at: number; readonly step: PlanStep; readonly close: boolean; readonly span: number };

/**
 * Where `source` changes so each `await x` becomes `__vkA(__vkF(), await x)` and each `for await`
 * loop puts the frame back at the top of its body and after it; null when there is nothing to
 * rewrite or the source does not parse (the engine then reports its own error).
 *
 * Code a direct `eval` runs from a string literal is rewritten inside the literal: webpack's
 * `eval-source-map` devtool, which next dev uses for its server bundles, puts every module there.
 */
export function planAwaits(source: string, parse: Parse, walk: FullAncestor): AwaitPlan | null {
  if (!source.includes("await")) return null;
  let program: Node;
  try {
    program = parse(source);
  } catch {
    return null;
  }
  const edits: Edit[] = [];
  const wrap = (node: Node, open: number, close: number): void => {
    const span = node.end - node.start;
    edits.push({ at: node.start, step: [node.start, open], close: false, span }, { at: node.end, step: [node.end, close], close: true, span });
  };
  walk(program, (node, _state, ancestors) => {
    if (node.type === "AwaitExpression") wrap(node, AWAIT_OPEN, AWAIT_CLOSE);
    const code = node.arguments?.[0];
    if (node.type === "CallExpression" && node.callee?.type === "Identifier" && node.callee.name === "eval" && code?.type === "Literal" && typeof code.value === "string") {
      const inner = planAwaits(code.value, parse, walk);
      if (inner !== null) {
        const step: PlanStep = jsonString(source.slice(code.start, code.end)) === code.value ? [code.start, code.end, inner] : [code.start, code.end, JSON.stringify(applyPlan(code.value, inner))];
        edits.push({ at: code.start, step, close: false, span: 0 });
      }
    }
    if (node.type !== "ForOfStatement" || node.await !== true || node.body === undefined) return;
    let statement = node;
    for (let index = ancestors.length - 2; index >= 0 && ancestors[index]?.type === "LabeledStatement"; index--) statement = ancestors[index] ?? statement;
    wrap(statement, LOOP_OPEN, LOOP_CLOSE);
    wrap(node.body, BODY_OPEN, BODY_CLOSE);
  });
  if (edits.length === 0) return null;
  edits.sort((a, b) => a.at - b.at || Number(b.close) - Number(a.close) || (a.close ? a.span - b.span : b.span - a.span));
  return edits.map((edit) => edit.step);
}

/** The value of `literal` when it is a JSON string, else undefined. */
function jsonString(literal: string): string | undefined {
  if (!literal.startsWith('"')) return undefined;
  try {
    const value: unknown = JSON.parse(literal);
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `source` with `plan` applied. Inserts no line breaks. Throws on a plan that does not fit
 * `source` (out of order, out of range, an await piece not at `await`), as a damaged stored plan would.
 */
export function applyPlan(source: string, plan: AwaitPlan): string {
  let out = "";
  let at = 0;
  for (const step of plan) {
    const [where, second, third] = step;
    if (!Number.isInteger(where) || where < at || where > source.length) throw new RangeError("await plan out of order");
    if (third === undefined) {
      const piece = PIECES[second];
      if (typeof piece !== "string" || (second === AWAIT_OPEN && !source.startsWith("await", where))) throw new RangeError("await plan names no piece here");
      out += source.slice(at, where) + piece;
      at = where;
      continue;
    }
    if (!Number.isInteger(second) || second < where || second > source.length) throw new RangeError("await plan out of range");
    let text: string;
    if (typeof third === "string") text = third;
    else {
      const value = jsonString(source.slice(where, second));
      if (value === undefined) throw new RangeError("await plan names no string literal here");
      text = JSON.stringify(applyPlan(value, third));
    }
    out += source.slice(at, where) + text;
    at = second;
  }
  return out + source.slice(at);
}

/** `source` rewritten as `planAwaits` describes, or null when it needs no rewrite. */
export function rewriteAwaits(source: string, parse: Parse, walk: FullAncestor): string | null {
  const plan = planAwaits(source, parse, walk);
  return plan === null ? null : applyPlan(source, plan);
}

/**
 * Plans kept by content, shared by every process. `read` answers undefined when it holds nothing
 * usable for `key`, null for a source that needs no rewrite.
 */
export type AwaitPlanStore = {
  read(key: string): AwaitPlan | null | undefined;
  write(key: string, plan: AwaitPlan | null): void;
};

/** Sources shorter than this are rewritten each time: in Chrome a stored plan's round trip (about 45 µs) costs what rewriting them does. */
export const STORE_MIN_LENGTH = 1024;

/**
 * `rewriteAwaits` with Node's own acorn, parsing as a script (a CommonJS body, vm code, a Function
 * body). With `store`, a plan another process (or an earlier session) made for the same text is
 * reused; the key covers the text, the rewriter's own code and acorn's version.
 */
export function scriptAwaitRewriter(load: (id: string) => unknown, store?: AwaitPlanStore): (source: string) => string | null {
  let tools: { parse: Parse; walk: FullAncestor; version: string } | undefined;
  return (source) => {
    if (!source.includes("await")) return null;
    if (tools === undefined) {
      const acorn = Object(load("internal/deps/acorn/acorn/dist/acorn"));
      const parse = Reflect.get(acorn, "parse") as (source: string, options: object) => Node;
      const walk = Reflect.get(Object(load("internal/deps/acorn/acorn-walk/dist/walk")), "fullAncestor") as FullAncestor;
      const options = { ecmaVersion: "latest", sourceType: "script", allowHashBang: true, allowReturnOutsideFunction: true };
      const version = contentHash(`${String(Reflect.get(acorn, "version"))}\n${JSON.stringify(options)}\n${PIECES.join("\n")}\n${planAwaits.toString()}\n${applyPlan.toString()}\n${jsonString.toString()}`);
      tools = { parse: (text) => parse(text, options), walk, version };
    }
    if (store === undefined || source.length < STORE_MIN_LENGTH) return rewriteAwaits(source, tools.parse, tools.walk);
    const key = `${tools.version}-${contentHash(source)}`;
    const stored = store.read(key);
    if (stored === null) return null;
    if (stored !== undefined) {
      try {
        return applyPlan(source, stored);
      } catch {
        // A plan that does not fit is planned again and replaced.
      }
    }
    const plan = planAwaits(source, tools.parse, tools.walk);
    store.write(key, plan);
    return plan === null ? null : applyPlan(source, plan);
  };
}

/**
 * 64 bits of `text` and its length as hex: FNV-1a over the even and the odd UTF-16 units, each
 * finished with murmur3's mix. Not cryptographic; it tells apart the sources one machine loads,
 * and a stored plan is checked against the source it is applied to.
 */
export function contentHash(text: string): string {
  let even = 0x811c9dc5 | 0;
  let odd = 0x9747b28c | 0;
  const length = text.length;
  let index = 0;
  for (; index + 1 < length; index += 2) {
    even = Math.imul(even ^ text.charCodeAt(index), 0x01000193);
    odd = Math.imul(odd ^ text.charCodeAt(index + 1), 0x5bd1e995);
  }
  if (index < length) even = Math.imul(even ^ text.charCodeAt(index), 0x01000193);
  const finish = (lane: number): string => {
    let h = lane ^ length;
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return ((h ^ (h >>> 16)) >>> 0).toString(16).padStart(8, "0");
  };
  return `${finish(even)}${finish(odd)}${length.toString(16)}`;
}
