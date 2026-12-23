const { AsyncLocalStorage } = require("node:async_hooks");
const als = new AsyncLocalStorage();
const get = () => als.getStore() ?? "-";
const log = (...args) => console.log(...args);
async function main() {
  await als.run("caller1", async () => {
    async function callee() {
      als.enterWith("callee1");
      log("1 callee sync", get());
      await null;
      log("1 callee after await", get());
    }
    await callee();
    log("1 caller after await", get());
  });
  log("1 after run", get());
  await als.run("caller2", async () => {
    async function callee() {
      await null;
      als.enterWith("callee2");
      log("2 callee after enterWith", get());
    }
    await callee();
    log("2 caller after await", get());
  });
  await als.run("caller3", async () => {
    await null;
    als.enterWith("entered3");
    log("3 after enterWith", get());
    await null;
    log("3 after second await", get());
    await new Promise((resolve) => setTimeout(resolve, 1));
    log("3 after timer", get());
  });
  log("3 after run", get());
  await als.run("caller4", async () => {
    function syncCallee() {
      als.enterWith("sync4");
    }
    syncCallee();
    log("4 after sync enterWith", get());
    await null;
    log("4 after await", get());
  });
  await als.run("caller5", async () => {
    const p = (async () => {
      als.enterWith("callee5");
    })();
    log("5 after unawaited call", get());
    await p;
    log("5 after await", get());
  });
  await als.run("caller6", async () => {
    const values = await Promise.all(
      [1, 2].map(async (n) => {
        await null;
        als.enterWith(`inner6-${n}`);
        return get();
      })
    );
    log("6 inner", values.join(","), "caller", get());
  });
  await als.run("caller7", async () => {
    await (async () => {
      await null;
      als.enterWith("callee7");
      await null;
    })();
    log("7 caller after await", get());
  });
  log("before top enterWith", get());
  als.enterWith("top");
  log("after top enterWith", get());
  await null;
  log("after await at top", get());
}
main().then(() => log("main then", get()));
log("sync end", get());
