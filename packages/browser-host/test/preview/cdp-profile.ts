/**
 * CPU profiles of every worker in a Chrome launched with `--remote-debugging-port`, nested workers
 * included (a kernel's process workers), over the browser's own CDP endpoint.
 */
import fs from "node:fs";
import path from "node:path";

type Message = { id?: number; result?: unknown; error?: { message: string }; sessionId?: string };

/** Starts the profiler in every worker now running; the returned function stops them and writes `<dir>/<n>.cpuprofile`. */
export async function profileWorkers(port: number, dir: string): Promise<() => Promise<string[]>> {
  const { webSocketDebuggerUrl } = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as {
    webSocketDebuggerUrl: string;
  };
  const socket = new WebSocket(webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  let next = 1;
  const waiting = new Map<number, (message: Message) => void>();
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as Message;
    if (message.id !== undefined) waiting.get(message.id)?.(message);
  };
  const send = (method: string, params: object = {}, sessionId?: string): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = next++;
      waiting.set(id, (message) =>
        message.error === undefined ? resolve(message.result) : reject(new Error(`${method}: ${message.error.message}`))
      );
      socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }));
    });
  const { targetInfos } = (await send("Target.getTargets")) as { targetInfos: { targetId: string; type: string }[] };
  const sessions: string[] = [];
  for (const target of targetInfos.filter((info) => info.type === "worker")) {
    const { sessionId } = (await send("Target.attachToTarget", { targetId: target.targetId, flatten: true })) as {
      sessionId: string;
    };
    await send("Profiler.enable", {}, sessionId);
    await send("Profiler.setSamplingInterval", { interval: 500 }, sessionId);
    await send("Profiler.start", {}, sessionId);
    sessions.push(sessionId);
  }
  return async () => {
    fs.mkdirSync(dir, { recursive: true });
    const files: string[] = [];
    for (const [index, sessionId] of sessions.entries()) {
      const { profile } = (await send("Profiler.stop", {}, sessionId).catch(() => ({ profile: undefined }))) as {
        profile?: unknown;
      };
      if (profile === undefined) continue;
      const file = path.join(dir, `${index}.cpuprofile`);
      fs.writeFileSync(file, JSON.stringify(profile));
      files.push(file);
    }
    socket.close();
    return files;
  };
}
