import { attachChannel, input, output, ParkClient, SyncClient } from "../../../src/kernel-channel/index.ts";
import type { CallResult, ChannelEndpoint } from "../../../src/kernel-channel/index.ts";
import { checksumReply, NR } from "../fake-kernel.ts";

const CALLS = 20_000;

function isEndpoint(value: unknown): value is ChannelEndpoint {
  return (
    typeof value === "object" &&
    value !== null &&
    "channel" in value &&
    value.channel instanceof SharedArrayBuffer &&
    "doorbell" in value &&
    value.doorbell instanceof SharedArrayBuffer
  );
}

addEventListener("message", (event: MessageEvent<unknown>) => {
  if (!isEndpoint(event.data)) return;
  const channel = attachChannel(event.data);
  const client = new SyncClient(channel);
  const parked: Promise<CallResult> = new ParkClient(channel).park(NR.waitHost, []);
  const payload = new Uint8Array(256);
  let mismatches = 0;
  const started = performance.now();
  for (let seq = 0; seq < CALLS; seq += 1) {
    payload[0] = seq & 0xff;
    const result = client.call(NR.checksum, [seq, input(payload), payload.byteLength, output(payload.byteLength)]);
    const expected = checksumReply(seq, payload);
    if (result.value !== expected.ret || result.outputs[0]?.[0] !== expected.echo[0]) mismatches += 1;
  }
  const elapsed = performance.now() - started;
  postMessage({
    kind: "synced",
    calls: CALLS,
    mismatches,
    microsPerCall: (elapsed * 1000) / CALLS,
    pid: client.call(NR.getpid, []).value
  });
  parked.then(
    (woke) => postMessage({ kind: "result", parkValue: woke.value }),
    (error: unknown) => postMessage({ kind: "result", parkError: error instanceof Error ? error.name : String(error) })
  );
});
