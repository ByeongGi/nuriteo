// The await rewrite (async-context.ts) for ES modules the browser links itself, for the module
// helper that serves them (module-loader/src/helper). The helper runs no Node lib/, so it loads the
// same vendored acorn directly: a UMD script that a bundler gives as CommonJS exports and a browser
// evaluating it as a module leaves on `globalThis.acorn`.
// @ts-expect-error The vendored acorn is a script with no type declarations.
import * as vendored from "../third_party/node/deps/acorn/acorn/dist/acorn.js";
// @ts-expect-error The same for acorn-walk, which a browser leaves on `globalThis.acorn.walk`.
import * as vendoredWalk from "../third_party/node/deps/acorn/acorn-walk/dist/walk.js";

import type { SourceRewrite } from "../../module-loader/src/transform/source-rewrite.ts";
import type { Acorn, AsyncAwaitPlanStore, AwaitPlan } from "./async-context.ts";
import { asyncAwaitRewriter, awaitRewriter } from "./async-context.ts";

function loaded(candidates: readonly unknown[], member: string): Record<string, unknown> {
  const found = candidates.find((candidate) => typeof Reflect.get(Object(candidate), member) === "function");
  if (found === undefined) throw new Error(`the vendored acorn did not load (no ${member})`);
  return found as Record<string, unknown>;
}

function loadAcorn(): Acorn {
  const global = Reflect.get(globalThis, "acorn") as unknown;
  const acorn = loaded([vendored, Reflect.get(Object(vendored), "default"), global], "parse");
  const walk = loaded(
    [vendoredWalk, Reflect.get(Object(vendoredWalk), "default"), Reflect.get(Object(global), "walk")],
    "fullAncestor"
  );
  return {
    parse: acorn["parse"] as Acorn["parse"],
    version: String(acorn["version"]),
    fullAncestor: walk["fullAncestor"] as Acorn["fullAncestor"]
  };
}

/**
 * The rewrite each ES module source gets before the browser compiles it. With `indexedDB`, plans
 * are kept in the helper's origin by content, so a later page (or session) does not parse a large
 * module again: Next's build reaches megabytes of ES modules, about 0.7 s of parsing on first use.
 */
export function moduleAwaitRewrite(indexedDB?: IDBFactory): SourceRewrite {
  if (indexedDB === undefined) {
    const rewrite = awaitRewriter(loadAcorn(), "module");
    return (source) => rewrite(source);
  }
  const rewrite = asyncAwaitRewriter(loadAcorn(), "module", indexedDbPlans(indexedDB));
  return (source) => rewrite(source);
}

/** Plans in one object store, by key; entries are small (about 20 bytes per await). */
function indexedDbPlans(factory: IDBFactory): AsyncAwaitPlanStore {
  const STORE = "plans";
  let opened: Promise<IDBDatabase> | undefined;
  const database = (): Promise<IDBDatabase> =>
    (opened ??= new Promise((resolve, reject) => {
      const request = factory.open("vk-await-plans", 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }));
  const run = async <T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const transaction = (await database()).transaction(STORE, mode);
    const request = action(transaction.objectStore(STORE));
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  };
  return {
    read: async (key) => {
      const value: unknown = await run("readonly", (store) => store.get(key));
      return value === null || Array.isArray(value) ? (value as AwaitPlan | null) : undefined;
    },
    write: async (key, plan) => void (await run("readwrite", (store) => store.put(plan, key)))
  };
}
