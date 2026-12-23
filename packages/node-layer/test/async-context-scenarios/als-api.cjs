const { AsyncLocalStorage, AsyncResource } = require("node:async_hooks");
const als = new AsyncLocalStorage();
const other = new AsyncLocalStorage();
const get = () => `${als.getStore() ?? "-"}/${other.getStore() ?? "-"}`;
const log = (...args) => console.log(...args);
let bound, snap, res, boundRes;
als.run("a", () => {
  log("run", get());
  other.run("o", () => {
    log("two stores", get());
    als.run("b", () => log("nested", get()));
    log("after nested", get());
  });
  als.exit(() => log("exit", get()));
  log("after exit", get());
  bound = AsyncLocalStorage.bind(() => get());
  snap = AsyncLocalStorage.snapshot();
  res = new AsyncResource("X");
  boundRes = res.bind(() => get());
});
als.run("c", () => {
  log("bound in c", bound());
  log(
    "snapshot in c",
    snap(() => get())
  );
  log(
    "resource in c",
    res.runInAsyncScope(() => get())
  );
  log("resource bind in c", boundRes());
  log("AsyncResource.bind in c", AsyncResource.bind(() => get())());
});
log(
  "run returns",
  als.run("r", () => 42),
  get()
);
try {
  als.run("t", () => {
    throw new Error("boom");
  });
} catch (e) {
  log("run throws", e.message, get());
}
als.disable();
log("disabled", get());
als.run("d", () => log("run after disable", get()));
als.run("e", async () => {
  await null;
  log("after await", get());
  setTimeout(() => {
    log("timer", get());
    log(
      "bound later",
      bound(),
      "snapshot later",
      snap(() => get())
    );
  }, 1);
});
const alsNoDefault = new AsyncLocalStorage({ defaultValue: "dflt", name: "named" });
log("defaultValue", alsNoDefault.getStore(), alsNoDefault.name);
alsNoDefault.run(undefined, () => log("run undefined", alsNoDefault.getStore()));
