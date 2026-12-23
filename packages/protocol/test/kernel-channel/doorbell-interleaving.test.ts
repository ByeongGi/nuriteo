// Every interleaving of the atomic steps of one client's `publish` with the real KernelServer
// loop, run in two workers in lock step. The doorbell protocol must never leave the kernel asleep
// on an unchanged bell while a request is pending. Deterministic: no step depends on the clock.
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";

import { publish } from "../../src/kernel-channel/client-slot.ts";
import { attachChannel, DOORBELL_WORD, SLOT_STATE } from "../../src/kernel-channel/index.ts";
import type { Channel } from "../../src/kernel-channel/index.ts";
import { NR } from "./fake-kernel.ts";
import { endpoint, Inbox, num } from "./harness.ts";
import { ACTOR_STATE, ACTOR_WORD, ACTOR_WORDS, dependent, STEPPED_OPERATIONS } from "./stepping.ts";
import type { SteppedOperation } from "./stepping.ts";

/** Only a hang detector: a granted step runs a few lines of code. */
const STEP_HANG_MS = 10_000;
const STEP_LIMIT = 200;

type Scenario = {
  readonly name: string;
  readonly spinBudget: number;
  /** Another channel in the same bitmap word has a request pending before the kernel starts. */
  readonly otherPending: boolean;
  /** The kernel parks first, then something else rings, and the client publishes as it wakes. */
  readonly ringFirst: boolean;
};

type Actor = { readonly index: number; readonly name: "K" | "C"; readonly inbox: Inbox; seq: number };
/** A point where both actors could step: 0 runs the kernel first, 1 the client. */
type Branch = { readonly choice: number };

const control = new Int32Array(new SharedArrayBuffer(2 * ACTOR_WORDS * Int32Array.BYTES_PER_ELEMENT));
const spawn = (index: number, name: "K" | "C", role: string): Actor => ({
  index,
  name,
  inbox: new Inbox(
    new Worker(new URL("./stepped-worker.ts", import.meta.url), { workerData: { role, control: control.buffer } })
  ),
  seq: 0
});
const kernel = spawn(0, "K", "kernel");
const client = spawn(1, "C", "client");

const word = (actor: Actor, at: number): number => Atomics.load(control, actor.index * ACTOR_WORDS + at);
const state = (actor: Actor): number => word(actor, ACTOR_WORD.state);
const nextStep = (actor: Actor): { readonly operation: SteppedOperation; readonly target: number } => {
  const operation = STEPPED_OPERATIONS[word(actor, ACTOR_WORD.operation)];
  if (operation === undefined) throw new Error(`${actor.name} waits on an unknown operation`);
  return { operation, target: word(actor, ACTOR_WORD.target) };
};

function awaitNext(actor: Actor): void {
  const at = actor.index * ACTOR_WORDS + ACTOR_WORD.seq;
  while (Atomics.load(control, at) === actor.seq) {
    if (Atomics.wait(control, at, actor.seq, STEP_HANG_MS) === "timed-out") {
      throw new Error(`${actor.name} made no step within ${STEP_HANG_MS} ms`);
    }
  }
  actor.seq = Atomics.load(control, at);
}

function grant(actor: Actor): void {
  Atomics.store(control, actor.index * ACTOR_WORDS + ACTOR_WORD.grant, 1);
  Atomics.notify(control, actor.index * ACTOR_WORDS + ACTOR_WORD.grant);
  awaitNext(actor);
}

type Outcome = {
  readonly trail: Branch[];
  readonly steps: string[];
  readonly served: boolean;
  readonly otherServed: boolean;
  readonly calls: number;
};

async function runSchedule(scenario: Scenario, prefix: readonly number[]): Promise<Outcome> {
  for (const actor of [kernel, client]) {
    Atomics.store(control, actor.index * ACTOR_WORDS + ACTOR_WORD.woke, 0);
    actor.seq = word(actor, ACTOR_WORD.seq);
  }
  kernel.inbox.worker.postMessage({ kind: "start", spinBudget: scenario.spinBudget });
  const opened = await kernel.inbox.next("opened");
  if (opened["kind"] === "error") throw new Error(String(opened["message"]));
  const subject: Channel = attachChannel(endpoint(opened["subject"]));
  const other: Channel = attachChannel(endpoint(opened["other"]));
  assert.equal(subject.pendingWord, other.pendingWord, "both channels share one bitmap word");
  if (scenario.otherPending) publish(other, other.slots.sync, NR.getpid, []);

  kernel.inbox.worker.postMessage({ kind: "run" });
  awaitNext(kernel);
  if (scenario.ringFirst) {
    while (state(kernel) === ACTOR_STATE.ready) grant(kernel);
    assert.equal(state(kernel), ACTOR_STATE.asleep, "kernel parked before the ring");
    Atomics.add(subject.bell, DOORBELL_WORD.bell, 1);
    Atomics.notify(subject.bell, DOORBELL_WORD.bell);
    awaitNext(kernel);
  }
  client.inbox.worker.postMessage({ kind: "publish", endpoint: subject.endpoint });
  awaitNext(client);

  const trail: Branch[] = [];
  const steps: string[] = [];
  // Sleep sets (Godefroid): an actor whose step was already explored first at an earlier branch
  // stays asleep until the other actor makes a step that depends on it, so each class of
  // schedules that differ only in the order of commuting steps runs once.
  let sleeping = new Set<Actor>();
  let covered = false;
  for (;;) {
    const kernelState = state(kernel);
    const clientState = state(client);
    if (clientState === ACTOR_STATE.done && kernelState === ACTOR_STATE.asleep) {
      // Asleep on the value it compares against: only another ring can wake it now.
      if (Atomics.load(subject.bell, DOORBELL_WORD.bell) === word(kernel, ACTOR_WORD.waitValue)) break;
      awaitNext(kernel);
      continue;
    }
    const enabled = [kernel, client].filter((actor) => state(actor) === ACTOR_STATE.ready);
    const [first, second] = covered ? [] : enabled.filter((actor) => !sleeping.has(actor));
    let actor = first;
    if (first === undefined) {
      // Every continuation from here reorders independent steps of a schedule already run.
      covered = true;
      actor = enabled[0];
    } else if (second !== undefined) {
      const choice = prefix[trail.length] ?? 0;
      trail.push({ choice });
      if (choice === 1) {
        sleeping.add(first);
        actor = second;
      }
    }
    if (actor === undefined) throw new Error(`no actor can step: kernel ${kernelState}, client ${clientState}`);
    const step = nextStep(actor);
    sleeping = new Set([...sleeping].filter((other) => other !== actor && !dependent(nextStep(other), step)));
    steps.push(`${actor.name}:${step.operation}@${step.target.toString(16)}`);
    if (steps.length > STEP_LIMIT) throw new Error(`no quiescence after ${STEP_LIMIT} steps: ${steps.join(" ")}`);
    Atomics.store(control, client.index * ACTOR_WORDS + ACTOR_WORD.woke, 0);
    grant(actor);
    // The client's notify woke the parked kernel: wait for it to reach its next step.
    if (actor === client && kernelState === ACTOR_STATE.asleep && word(client, ACTOR_WORD.woke) > 0) awaitNext(kernel);
  }

  const served = Atomics.load(subject.words, subject.slots.sync.stateIndex) === SLOT_STATE.response;
  const otherServed = Atomics.load(other.words, other.slots.sync.stateIndex) === SLOT_STATE.response;
  kernel.inbox.worker.postMessage({ kind: "stop" });
  const stopped = await kernel.inbox.next("stopped");
  if (stopped["kind"] === "error") throw new Error(String(stopped["message"]));
  return { trail, steps, served, otherServed, calls: num(stopped, "calls") };
}

const scenarios: readonly Scenario[] = [
  { name: "idle kernel", spinBudget: 0, otherPending: false, ringFirst: false },
  { name: "kernel that spins twice before parking", spinBudget: 2, otherPending: false, ringFirst: false },
  { name: "another channel's bit in the same word", spinBudget: 0, otherPending: true, ringFirst: false },
  { name: "kernel woken by another ring", spinBudget: 0, otherPending: false, ringFirst: true }
];

try {
  for (const scenario of scenarios) {
    let prefix: number[] = [];
    let schedules = 0;
    let rang = 0;
    for (;;) {
      const outcome = await runSchedule(scenario, prefix);
      schedules += 1;
      const schedule = outcome.steps.join(" ");
      assert.ok(
        outcome.served,
        `${scenario.name}: lost wakeup, the kernel sleeps on an unchanged bell with a request pending after ${schedule}`
      );
      assert.equal(
        outcome.otherServed,
        scenario.otherPending,
        `${scenario.name}: the other channel's request is served exactly when it was made`
      );
      assert.equal(
        outcome.calls,
        scenario.otherPending ? 2 : 1,
        `${scenario.name}: every request served exactly once after ${schedule}`
      );
      if (outcome.steps.some((step) => step.startsWith("C:add"))) rang += 1;
      const last = outcome.trail.findLastIndex((branch) => branch.choice === 0);
      if (last < 0) break;
      prefix = [...outcome.trail.slice(0, last).map((branch) => branch.choice), 1];
    }
    assert.ok(
      rang > 0 && rang < schedules,
      `${scenario.name}: schedules cover both a client that rings and one that does not (${rang} of ${schedules} rang)`
    );
    console.log(
      `  doorbell interleavings, ${scenario.name}: ${schedules} schedules, ${rang} rang the bell, 0 lost wakeups`
    );
  }
} finally {
  await Promise.all([kernel, client].map((actor) => actor.inbox.worker.terminate()));
}

console.log("kernel-channel doorbell interleaving test ok");
