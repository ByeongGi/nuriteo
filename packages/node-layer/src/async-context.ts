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

/**
 * The hooks rewritten code calls. `__vkF()` reads the frame (boxed, so "no frame" differs from
 * "nothing pending"), `__vkA(value, boxed)` puts a boxed frame back and yields `value`, and
 * `__vkR(pending)` puts back the frame of an await that rejected, if one is pending.
 */
export const RESTORE_HOOK = "__vkA";
export const CAPTURE_HOOK = "__vkF";
export const RESTORE_PENDING_HOOK = "__vkR";
export const ASYNC_CONTEXT_HOOKS: readonly string[] = [CAPTURE_HOOK, RESTORE_HOOK, RESTORE_PENDING_HOOK];

/** The boxed empty frame. */
const NO_FRAME = Object.freeze({});
const box = (value: unknown): unknown => (value === undefined ? NO_FRAME : value);
const unbox = (boxed: unknown): unknown => (boxed === NO_FRAME ? undefined : boxed);

/**
 * The frame a rejection happened in, where the layer saw it (`Promise.reject`, or a `then`
 * callback that threw), keyed by the reason. V8 hands Node every rejection synchronously, in its
 * frame; the browser reports an unhandled one a task later, when the frame is whatever ran last.
 */
const rejections = new WeakMap<object, unknown>();

function noteRejection(reason: unknown, captured: unknown): void {
  if ((typeof reason === "object" && reason !== null) || typeof reason === "function") rejections.set(reason, captured);
}

/** The frame a rejection with `reason` happened in, if the layer saw it; else the frame current now. */
export function rejectionFrame(reason: unknown): unknown {
  return (typeof reason === "object" && reason !== null) || typeof reason === "function"
    ? rejections.has(reason)
      ? rejections.get(reason)
      : frame
    : frame;
}

/** Runs `fn` with `captured` as the frame and puts the caller's back: a callback's scope in node::MakeCallback. */
export function runInFrame<T>(captured: unknown, fn: () => T): T {
  const prior = frame;
  frame = captured;
  try {
    return fn();
  } finally {
    frame = prior;
  }
}

/**
 * Wraps the realm's `then` and installs the hooks rewritten code calls. Runs once per worker,
 * before Node's primordials capture `Promise.prototype.then`, so lib/'s own reactions carry it too.
 */
export function installAsyncContext(): void {
  if (Object.prototype.hasOwnProperty.call(globalThis, CAPTURE_HOOK)) return;
  const nativeThen = Promise.prototype.then;
  const nativeReject = Promise.reject;
  const bind = (callback: unknown, captured: unknown): unknown =>
    typeof callback !== "function"
      ? callback
      : function (this: unknown, value: unknown): unknown {
          const prior = frame;
          frame = captured;
          try {
            return Reflect.apply(callback, this, [value]);
          } catch (error) {
            // The reaction rejects the promise `then` returned with this, here, in this frame.
            noteRejection(error, captured);
            throw error;
          } finally {
            frame = prior;
          }
        };
  const then = {
    then(this: Promise<unknown>, onFulfilled?: unknown, onRejected?: unknown): Promise<unknown> {
      return Reflect.apply(nativeThen, this, [bind(onFulfilled, frame), bind(onRejected, frame)]) as Promise<unknown>;
    }
  }.then;
  Object.defineProperty(Promise.prototype, "then", {
    value: then,
    writable: true,
    configurable: true,
    enumerable: false
  });
  const reject = {
    reject(this: unknown, reason?: unknown): Promise<never> {
      noteRejection(reason, frame);
      return Reflect.apply(nativeReject, this, [reason]) as Promise<never>;
    }
  }.reject;
  Object.defineProperty(Promise, "reject", { value: reject, writable: true, configurable: true, enumerable: false });
  const hooks: Record<string, unknown> = {
    [CAPTURE_HOOK]: () => box(frame),
    [RESTORE_HOOK]: (value: unknown, captured: unknown) => {
      frame = unbox(captured);
      return value;
    },
    [RESTORE_PENDING_HOOK]: (pending: unknown) => {
      if (pending !== undefined) frame = unbox(pending);
      return undefined;
    }
  };
  for (const [name, value] of Object.entries(hooks))
    Object.defineProperty(globalThis, name, { value, writable: false, configurable: false, enumerable: false });
}

type Node = {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly await?: boolean;
  readonly kind?: string;
  readonly body?: Node;
  readonly params?: readonly Node[];
  readonly expression?: boolean;
  readonly block?: Node;
  readonly handler?: Node | null;
  readonly finalizer?: Node | null;
  readonly callee?: Node & { readonly name?: string };
  readonly declarations?: readonly (Node & { readonly id?: Node & { readonly name?: string } })[];
  readonly arguments?: readonly (Node & { readonly value?: unknown })[];
};
export type Parse = (source: string) => Node;
/** acorn-walk's `fullAncestor`: every node with its ancestors, outermost first and the node last. */
export type FullAncestor = (
  node: Node,
  callback: (node: Node, state: unknown, ancestors: readonly Node[]) => void
) => void;

/**
 * The text the rewrite inserts, by the index a plan step names. In each function that awaits,
 * `__vkf` holds the frame of the await it is suspended at (until that await settles), and `__vkv`
 * the operand between its evaluation and the await. The frame is read after the operand, as V8
 * records it when the await itself runs, so an `enterWith` inside the awaited call carries over.
 */
const PIECES = [
  // await x  ->  __vkA(await(__vkv=x,__vkf=__vkF(),__vkv),__vkf,__vkv=__vkf=void 0); the open replaces `await`.
  `${RESTORE_HOOK}(await(__vkv=`,
  `,__vkf=${CAPTURE_HOOK}(),__vkv),__vkf,__vkv=__vkf=void 0)`,
  // for await: the frame each implicit await of the iterator resumes with.
  `{let __vkl=__vkf=${CAPTURE_HOOK}();`,
  `${RESTORE_HOOK}(0,__vkl);__vkf=void 0;}`,
  `{${RESTORE_HOOK}(0,__vkl);__vkf=void 0;try{`,
  `}finally{__vkf===void 0&&(__vkl=__vkf=${CAPTURE_HOOK}())}}`,
  // The two variables, in each function that awaits (hoisted from the end of its body).
  ";var __vkf,__vkv;",
  "\nvar __vkf,__vkv;",
  "{var __vkf,__vkv;return(",
  ")}",
  // A catch or finally an await can reject into: the frame of the await that rejected.
  `__vkv=__vkf=${RESTORE_PENDING_HOOK}(__vkf);`,
  // A block with `await using`: the frame its disposal resumes with.
  `{let __vku=${CAPTURE_HOOK}();`,
  `;__vku=${CAPTURE_HOOK}();`,
  `${RESTORE_HOOK}(0,__vku);}`
] as const;
const [
  AWAIT_OPEN,
  AWAIT_CLOSE,
  LOOP_OPEN,
  LOOP_CLOSE,
  BODY_OPEN,
  BODY_CLOSE,
  VARS,
  PROGRAM_VARS,
  ARROW_OPEN,
  ARROW_CLOSE,
  CATCH,
  USING_OPEN,
  USING_END,
  USING_CLOSE
] = PIECES.map((_, index) => index) as [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number
];

/**
 * The rewrite of one source as data, in source order: `[at, piece]` inserts `PIECES[piece]` at
 * `at` (the await piece replaces the `await` keyword there); `[at, end, inner]` replaces the JSON
 * string literal `source[at, end)` with its value rewritten by `inner`; `[at, end, text]` replaces
 * it with `text`, for a literal JSON cannot read.
 */
export type AwaitPlan = readonly PlanStep[];
type PlanStep =
  | readonly [at: number, piece: number]
  | readonly [at: number, end: number, inner: AwaitPlan]
  | readonly [at: number, end: number, text: string];

/** `rank` orders edits at one offset: closes before opens, inner closes first, outer opens first. */
type Edit = { readonly at: number; readonly step: PlanStep; readonly close: boolean; readonly rank: number };

const FUNCTION_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

/** Whether `node` is a call of the hook `name`, as a statement's expression or alone. */
function callsHook(node: Node | undefined, name: string): boolean {
  const call = node?.type === "ExpressionStatement" ? (node as Node & { readonly expression?: Node }).expression : node;
  return call?.type === "CallExpression" && call.callee?.type === "Identifier" && call.callee.name === name;
}

/** Whether `node` declares the variable `name` (`let __vkl=...`, `var __vkf,__vkv`). */
function declares(node: Node | undefined, name: string): boolean {
  return (
    node?.type === "VariableDeclaration" && (node.declarations ?? []).some((declarator) => declarator.id?.name === name)
  );
}

/**
 * Source already rewritten, as Function.prototype.toString gives it back (a rewritten function
 * handed to vm, `new Function` or a worker's eval), is left as it is: rewriting it twice would
 * clear `__vkf` in the inner await before the outer one reads it.
 */
function rewritten(node: Node, ancestors: readonly Node[]): boolean {
  const parent = ancestors[ancestors.length - 2];
  if (node.type === "AwaitExpression") return callsHook(parent, RESTORE_HOOK) && parent?.arguments?.[0] === node;
  if (node.type === "ForOfStatement")
    return (
      node.body?.type === "BlockStatement" &&
      callsHook((node.body as Node & { readonly body?: readonly Node[] }).body?.[0], RESTORE_HOOK)
    );
  // `await using`: its block sits in one that starts by declaring __vku.
  const outer = ancestors[ancestors.length - 3] as (Node & { readonly body?: readonly Node[] }) | undefined;
  return outer?.type === "BlockStatement" && declares(outer.body?.[0], "__vku");
}

/** The offset just past the `=>` of `arrow`, skipping comments; -1 when there is none. */
function arrowAt(source: string, arrow: Node): number {
  const params = arrow.params ?? [];
  let at = params.length === 0 ? arrow.start : (params[params.length - 1]?.end ?? arrow.start);
  const limit = arrow.body?.start ?? arrow.end;
  while (at < limit) {
    if (source.startsWith("/*", at)) at = source.indexOf("*/", at + 2) + 2;
    else if (source.startsWith("//", at)) at = source.indexOf("\n", at);
    else if (source.startsWith("=>", at)) return at + 2;
    else at += 1;
    if (at <= 0) return -1;
  }
  return -1;
}

/**
 * Where `source` changes so each await resumes in the frame it was entered with; null when there
 * is nothing to rewrite or the source does not parse (the engine then reports its own error).
 * Covered: `await x`; the implicit awaits of `for await` and of a block's `await using`; a catch
 * or finally an await rejects into. A `yield` in an async generator needs nothing: the generator
 * resumes inside its consumer's `next()`, in the consumer's frame, as in V8.
 *
 * Code a direct `eval` runs from a string literal is rewritten inside the literal: webpack's
 * `eval-source-map` devtool, which next dev uses for its server bundles, puts every module there.
 */
export function planAwaits(source: string, parse: Parse, fullAncestor: FullAncestor): AwaitPlan | null {
  const walk = (root: Node, visit: (node: Node, ancestors: readonly Node[]) => void): void =>
    fullAncestor(root, (node, _state, ancestors) => visit(node, ancestors));
  if (!source.includes("await")) return null;
  let program: Node;
  try {
    program = parse(source);
  } catch {
    return null;
  }
  const edits: Edit[] = [];
  const insert = (at: number, piece: number, close: boolean, rank: number): void =>
    void edits.push({ at, step: [at, piece], close, rank });
  const wrap = (node: Node, open: number, close: number, rank = node.end - node.start): void => {
    insert(node.start, open, false, rank);
    insert(node.end, close, true, rank);
  };
  /** Functions (or the program, for top-level await) that await, and the try statements an await can reject into. */
  const owners = new Set<Node>();
  const tries = new Map<Node, { handler: boolean; finalizer: boolean }>();
  const awaitPoint = (ancestors: readonly Node[]): void => {
    let index = ancestors.length - 2;
    while (index > 0 && !FUNCTION_TYPES.has(ancestors[index]?.type ?? "")) index -= 1;
    const owner = ancestors[Math.max(index, 0)];
    if (owner !== undefined) owners.add(owner);
    for (let at = Math.max(index, 0) + 1; at < ancestors.length - 1; at++) {
      const statement = ancestors[at];
      if (statement?.type !== "TryStatement") continue;
      const child = ancestors[at + 1];
      const marks = tries.get(statement) ?? { handler: false, finalizer: false };
      if (child === statement.block) marks.handler = marks.finalizer = true;
      else if (child === statement.handler) marks.finalizer = true;
      tries.set(statement, marks);
    }
  };
  walk(program, (node, ancestors) => {
    if (node.type === "AwaitExpression" && !rewritten(node, ancestors)) {
      awaitPoint(ancestors);
      insert(node.start, AWAIT_OPEN, false, 0);
      insert(node.end, AWAIT_CLOSE, true, 0);
    }
    const code = node.arguments?.[0];
    if (
      node.type === "CallExpression" &&
      node.callee?.type === "Identifier" &&
      node.callee.name === "eval" &&
      code?.type === "Literal" &&
      typeof code.value === "string"
    ) {
      const inner = planAwaits(code.value, parse, fullAncestor);
      if (inner !== null) {
        const step: PlanStep =
          jsonString(source.slice(code.start, code.end)) === code.value
            ? [code.start, code.end, inner]
            : [code.start, code.end, JSON.stringify(applyPlan(code.value, inner))];
        edits.push({ at: code.start, step, close: false, rank: 0 });
      }
    }
    if (node.type === "VariableDeclaration" && node.kind === "await using" && !rewritten(node, ancestors)) {
      awaitPoint(ancestors);
      const block = ancestors[ancestors.length - 2];
      const parent = ancestors[ancestors.length - 3];
      if (
        block?.type === "BlockStatement" &&
        parent !== undefined &&
        !FUNCTION_TYPES.has(parent.type) &&
        !edits.some((edit) => edit.at === block.end - 1 && edit.step[1] === USING_END)
      ) {
        wrap(block, USING_OPEN, USING_CLOSE);
        insert(block.end - 1, USING_END, true, block.end - block.start);
      }
    }
    if (node.type !== "ForOfStatement" || node.await !== true || node.body === undefined || rewritten(node, ancestors))
      return;
    awaitPoint(ancestors);
    let statement = node;
    for (let index = ancestors.length - 2; index >= 0 && ancestors[index]?.type === "LabeledStatement"; index--)
      statement = ancestors[index] ?? statement;
    wrap(statement, LOOP_OPEN, LOOP_CLOSE);
    // Outside a block of the body's own span that the body may be (an `await using` block).
    wrap(node.body, BODY_OPEN, BODY_CLOSE, node.body.end - node.body.start + 1);
  });
  if (edits.length === 0) return null;
  for (const owner of owners) {
    const span = owner.end - owner.start + 1;
    if (owner.type === "Program") insert(owner.end, PROGRAM_VARS, true, span);
    else if (owner.body?.type === "BlockStatement") insert(owner.body.end - 1, VARS, true, span);
    else if (owner.body !== undefined) {
      const at = arrowAt(source, owner);
      if (at < 0) return null;
      insert(at, ARROW_OPEN, false, span);
      insert(owner.end, ARROW_CLOSE, true, span);
    }
  }
  for (const [statement, marks] of tries) {
    for (const block of [
      marks.handler ? statement.handler?.body : undefined,
      marks.finalizer ? statement.finalizer : undefined
    ]) {
      if (block !== undefined && block !== null) insert(block.start + 1, CATCH, false, block.end - block.start);
    }
  }
  edits.sort(
    (a, b) => a.at - b.at || Number(b.close) - Number(a.close) || (a.close ? a.rank - b.rank : b.rank - a.rank)
  );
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
    if (!Number.isInteger(where) || where < at || where > source.length)
      throw new RangeError("await plan out of order");
    if (third === undefined) {
      const piece = PIECES[second];
      if (typeof piece !== "string" || (second === AWAIT_OPEN && !source.startsWith("await", where)))
        throw new RangeError("await plan names no piece here");
      out += source.slice(at, where) + piece;
      at = second === AWAIT_OPEN ? where + "await".length : where;
      continue;
    }
    if (!Number.isInteger(second) || second < where || second > source.length)
      throw new RangeError("await plan out of range");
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
export function rewriteAwaits(source: string, parse: Parse, fullAncestor: FullAncestor): string | null {
  const plan = planAwaits(source, parse, fullAncestor);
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

/** What the rewrite needs of acorn: its `parse` and its version (part of a stored plan's key), and acorn-walk's `fullAncestor`. */
export type Acorn = {
  readonly parse: (source: string, options: object) => unknown;
  readonly version: string;
  readonly fullAncestor: FullAncestor;
};

/**
 * `rewriteAwaits` with `acorn`, parsing `source` as a script (a CommonJS body, vm code, a Function
 * body) or as a module. With `store`, a plan another process (or an earlier session) made for the
 * same text is reused; the key covers the text, the rewriter's own code and acorn's version.
 */
export function awaitRewriter(
  acorn: Acorn,
  sourceType: "script" | "module",
  store?: AwaitPlanStore
): (source: string) => string | null {
  const planner = awaitPlanner(acorn, sourceType);
  return (source) => {
    if (!source.includes("await")) return null;
    if (store === undefined || source.length < STORE_MIN_LENGTH) return planner.rewrite(source);
    const key = planner.key(source);
    const stored = store.read(key);
    if (stored === null) return null;
    if (stored !== undefined) {
      try {
        return applyPlan(source, stored);
      } catch {
        // A plan that does not fit is planned again and replaced.
      }
    }
    const plan = planner.plan(source);
    store.write(key, plan);
    return plan === null ? null : applyPlan(source, plan);
  };
}

/** Plans kept where reads and writes are asynchronous (the module helper's IndexedDB). */
export type AsyncAwaitPlanStore = {
  read(key: string): Promise<AwaitPlan | null | undefined>;
  write(key: string, plan: AwaitPlan | null): Promise<void>;
};

/** `awaitRewriter` over an asynchronous store. */
export function asyncAwaitRewriter(
  acorn: Acorn,
  sourceType: "script" | "module",
  store: AsyncAwaitPlanStore
): (source: string) => Promise<string | null> {
  const planner = awaitPlanner(acorn, sourceType);
  return async (source) => {
    if (!source.includes("await")) return null;
    if (source.length < STORE_MIN_LENGTH) return planner.rewrite(source);
    const key = planner.key(source);
    const stored = await store.read(key).catch(() => undefined);
    if (stored === null) return null;
    if (stored !== undefined) {
      try {
        return applyPlan(source, stored);
      } catch {
        // Planned again below.
      }
    }
    const plan = planner.plan(source);
    await store.write(key, plan).catch(() => undefined);
    return plan === null ? null : applyPlan(source, plan);
  };
}

/** Parsing as `sourceType`, a source's plan, its rewrite, and the key a stored plan is kept under. */
function awaitPlanner(
  acorn: Acorn,
  sourceType: "script" | "module"
): { plan(source: string): AwaitPlan | null; rewrite(source: string): string | null; key(source: string): string } {
  const options =
    sourceType === "script"
      ? { ecmaVersion: "latest", sourceType, allowHashBang: true, allowReturnOutsideFunction: true }
      : { ecmaVersion: "latest", sourceType, allowHashBang: true };
  const parse: Parse = (text) => acorn.parse(text, options) as Node;
  let version: string | undefined;
  return {
    plan: (source) => planAwaits(source, parse, acorn.fullAncestor),
    rewrite: (source) => rewriteAwaits(source, parse, acorn.fullAncestor),
    key: (source) => {
      version ??= contentHash(
        `${acorn.version}\n${JSON.stringify(options)}\n${PIECES.join("\n")}\n${planAwaits.toString()}\n${rewritten.toString()}\n${applyPlan.toString()}\n${jsonString.toString()}`
      );
      return `${version}-${contentHash(source)}`;
    }
  };
}

/** `awaitRewriter` with the acorn Node's lib/ carries, loaded through `load` on first use. */
export function libAwaitRewriter(
  load: (id: string) => unknown,
  sourceType: "script" | "module",
  store?: AwaitPlanStore
): (source: string) => string | null {
  let rewrite: ((source: string) => string | null) | undefined;
  return (source) => {
    if (!source.includes("await")) return null;
    if (rewrite === undefined) {
      const acorn = Object(load("internal/deps/acorn/acorn/dist/acorn")) as Omit<Acorn, "fullAncestor">;
      const fullAncestor = Reflect.get(
        Object(load("internal/deps/acorn/acorn-walk/dist/walk")),
        "fullAncestor"
      ) as FullAncestor;
      rewrite = awaitRewriter({ parse: acorn.parse, version: acorn.version, fullAncestor }, sourceType, store);
    }
    return rewrite(source);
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
