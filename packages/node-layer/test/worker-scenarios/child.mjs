import { parentPort, workerData, threadId, isMainThread } from "node:worker_threads";
parentPort.postMessage({ doubled: workerData.n * 2, threadId, isMainThread, pid: process.pid > 0 });
