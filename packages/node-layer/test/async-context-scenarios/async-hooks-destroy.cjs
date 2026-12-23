// async_hooks destroy for the resources lib/ itself retires: a timer that fired or was cleared, an
// interval cleared, an immediate and a tick that ran, an AsyncResource that emitted destroy. React's
// development server keeps a record per resource until destroy comes, so a missing destroy grows
// its map with every request.
const async_hooks = require("node:async_hooks");

const TYPES = new Set(["Timeout", "Immediate", "TickObject", "Scenario"]);
const inits = new Map();
const destroyed = new Set();
let recording = true;
async_hooks
  .createHook({
    init(asyncId, type) {
      if (recording && TYPES.has(type)) inits.set(asyncId, type);
    },
    destroy(asyncId) {
      destroyed.add(asyncId);
    }
  })
  .enable();

setTimeout(() => {}, 1);
clearTimeout(setTimeout(() => {}, 10_000));
const interval = setInterval(() => clearInterval(interval), 1);
setImmediate(() => {});
process.nextTick(() => {});
const resource = new async_hooks.AsyncResource("Scenario");
resource.runInAsyncScope(() => {});
resource.emitDestroy();
recording = false;

setTimeout(() => {
  setImmediate(() => {
    const byType = {};
    for (const [id, type] of inits) {
      byType[type] ??= { made: 0, destroyed: 0 };
      byType[type].made += 1;
      if (destroyed.has(id)) byType[type].destroyed += 1;
    }
    console.log(JSON.stringify(Object.fromEntries(Object.entries(byType).sort(([a], [b]) => a.localeCompare(b)))));
  });
}, 20);
