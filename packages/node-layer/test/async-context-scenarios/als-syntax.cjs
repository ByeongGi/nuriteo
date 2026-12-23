const { AsyncLocalStorage } = require("node:async_hooks");
const als = new AsyncLocalStorage();
const seen = [];
const mark = (label) => seen.push(`${label}: ${als.getStore() ?? "-"}`);
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function* numbers(tag) {
  mark(`${tag} gen start`);
  await tick(1);
  mark(`${tag} gen after await`);
  yield 1;
  mark(`${tag} gen after yield 1`);
  yield 2;
  mark(`${tag} gen after yield 2`);
}
class Holder {
  field = async () => {
    await tick(1);
    mark(`${this.tag} class field arrow after await`);
  };
  static make(tag) {
    const h = new Holder();
    h.tag = tag;
    return h;
  }
  async method() {
    await null;
    mark(`${this.tag} method after await`);
  }
}
const settleFrom = (store, ms, settle) => als.run(store, () => setTimeout(settle, ms));
async function* rejectingFrom(store, ms) {
  yield 1;
  await new Promise((_, reject) => settleFrom(store, ms, () => reject(new Error("gen"))));
}
async function request(tag, ms) {
  await tick(ms);
  try {
    await new Promise((_, reject) => settleFrom("other", ms, () => reject(new Error("x"))));
  } catch {
    mark(`${tag} catch after await rejected from another store`);
  }
  try {
    await new Promise((_, reject) => settleFrom("other", ms, () => reject(new Error("x"))));
  } catch {
    await null;
    mark(`${tag} await inside catch`);
  } finally {
    mark(`${tag} finally after catch`);
  }
  await new Promise((resolve) => settleFrom("other", ms, resolve));
  mark(`${tag} after await resolved from another store`);
  try {
    for await (const _ of rejectingFrom("other", ms)) mark(`${tag} body before rejection`);
  } catch {
    mark(`${tag} catch after for await rejected from another store`);
  }
  const lateRejection = new Promise((_, reject) => settleFrom("other", ms, () => reject(new Error("late"))));
  lateRejection.catch(() => {});
  await tick(ms * 3);
  try {
    await lateRejection;
  } catch {
    mark(`${tag} catch after awaiting an already rejected promise`);
  }
  try {
    await Promise.reject(new Error("no"));
  } catch {
    mark(`${tag} catch after rejected await`);
  }
  try {
    await tick(ms);
    throw new Error("sync");
  } catch {
    mark(`${tag} catch after sync throw`);
  }
  try {
    try {
      await Promise.reject(new Error("no"));
    } finally {
      mark(`${tag} finally after rejected await`);
    }
  } catch {
    mark(`${tag} outer catch`);
  }
  const gen = als.run(`${tag}-gen-created`, () => numbers(tag));
  for await (const n of gen) {
    mark(`${tag} for await body ${n}`);
    await tick(ms);
  }
  mark(`${tag} after for await`);
  const it = numbers(`${tag} manual`);
  await als.run(`${tag}-next1`, () => it.next());
  await als.run(`${tag}-next2`, () => it.next());
  await als.run(`${tag}-next3`, () => it.next());
  mark(`${tag} after manual next`);
  async function* failing() {
    yield 1;
    await tick(ms);
    throw new Error("gen");
  }
  try {
    for await (const _ of failing()) {
      await tick(ms);
    }
  } catch {
    mark(`${tag} catch after for await rejection`);
  }
  {
    await using _resource = {
      async [Symbol.asyncDispose]() {
        await tick(ms);
      }
    };
    mark(`${tag} in await using block`);
  }
  mark(`${tag} after await using block`);
  const holder = Holder.make(tag);
  await holder.field();
  await holder.method();
  const arrow = async () => await tick(ms);
  await arrow();
  mark(`${tag} after expression arrow`);
  await (0, eval)("(async () => 1)")();
  mark(`${tag} after indirect eval async`);
  await new Function("return (async (t) => { await t(1); })")()(tick);
  mark(`${tag} after new Function async`);
  const results = await Promise.all(
    [1, 2].map(async (i) => {
      await tick(i);
      return als.getStore();
    })
  );
  mark(`${tag} Promise.all of async map ${results.join(",")}`);
  return als.getStore();
}
Promise.all([als.run("a", () => request("a", 3)), als.run("b", () => request("b", 1))]).then((values) => {
  mark(`results ${values.join(",")}`);
  for (const line of seen.sort()) console.log(line);
});
