/**
 * The kernel's sandbox origin in Chrome, against an attacker who already escaped the Node layer:
 * code evaluated in a guest process worker's own global (Playwright's worker handle is the escape
 * hook), then in the kernel frame's document itself. Neither reaches the app's cookies, storage or
 * API, another project's storage, or the app's window outside the protocol. A frame that answers
 * the protocol with garbage leaves the Studio working. Runs in Chrome's real storage partitioning,
 * in an off-the-record context and in a profile on disk.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import type { BrowserContext, Page, Worker } from "@playwright/test";

import {
  buildFixture,
  followTerminal,
  HOSTILE_PROJECT,
  kernelScreen,
  openTerminal,
  privateContext,
  profileContext,
  SCRATCH,
  SESSION_COOKIE,
  startServer,
  studioReady,
  waitForPrompt
} from "./kernel-terminal-harness.ts";
import type { FixtureServer } from "./kernel-terminal-harness.ts";

const OTHER_PROJECT = "0199ee6c-c777-7000-8000-00000000c0b2";
let checks = 0;
const check = (name: string): void => {
  checks += 1;
  console.log(`  ok ${name}`);
};

/** Plants something the attacker must not find in every store the app's origin has. */
async function plantAppSecrets(page: Page): Promise<void> {
  await page.evaluate(async () => {
    localStorage.setItem("app-secret", "local");
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open("app-secret-db");
      open.onsuccess = () => {
        open.result.close();
        resolve();
      };
      open.onerror = () => reject(open.error);
    });
    const root = await navigator.storage.getDirectory();
    await (await (await root.getFileHandle("app-secret.txt", { create: true })).createWritable()).close();
    await (await caches.open("app-secret-cache")).put("/app-secret", new Response("cached"));
  });
}

async function runningKernel(page: Page, server: FixtureServer, project?: string): Promise<void> {
  await page.goto(`${server.origin}/${project === undefined ? "" : `?project=${project}`}`);
  await studioReady(page);
  await openTerminal(page);
  await kernelScreen(page);
  await followTerminal(page);
  await waitForPrompt(page);
}

/**
 * A process worker on the runtime origin that can run code now: one parked in Atomics.wait for a
 * guest's syscall cannot, so this takes a warm one waiting for its next guest (same origin, CSP
 * and global as any guest's).
 */
async function guestWorker(page: Page, runtimeOrigin: string): Promise<Worker> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    for (const worker of page
      .workers()
      .filter(
        (candidate) => candidate.url().startsWith(`${runtimeOrigin}/`) && candidate.url().includes("/process-worker.js")
      )) {
      const answered = await Promise.race([
        worker.evaluate(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 1_000))
      ]).catch(() => false);
      if (answered) return worker;
    }
    await page.waitForTimeout(100);
  }
  throw new Error("no process worker on the runtime origin answered");
}

async function attack(context: BrowserContext, label: string, server: FixtureServer): Promise<void> {
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const runtimeOrigin = await server.runtimeOrigin();
  const otherOrigin = await server.runtimeOrigin(OTHER_PROJECT);

  const other = await context.newPage();
  await runningKernel(other, server, OTHER_PROJECT);
  await other.evaluate(() =>
    window.__kernelJourney.kernel?.workbench?.writeFile(
      "/home/user/other-secret.txt",
      new TextEncoder().encode("other project")
    )
  );
  await other.evaluate(() => window.__kernelJourney.kernel?.workbench?.sync());

  await runningKernel(page, server);
  await plantAppSecrets(page);
  assert.equal(await page.evaluate(() => crossOriginIsolated), true);
  const frame = page.frames().find((candidate) => candidate.url().startsWith(`${runtimeOrigin}/`));
  assert.ok(frame !== undefined, "the kernel runs in a frame on the project's runtime origin");
  assert.equal(await frame.evaluate(() => crossOriginIsolated), true, "the frame is cross-origin isolated");
  const cdp = await context.newCDPSession(page);
  const { targetInfos } = (await cdp.send("Target.getTargets")) as { targetInfos: { type: string; url: string }[] };
  assert.ok(
    targetInfos.some((target) => target.type === "iframe" && target.url.startsWith(`${runtimeOrigin}/`)),
    "Chrome runs the runtime frame out of process"
  );
  check(`${label}: the kernel runs in an isolated, out-of-process frame on its own site`);

  const worker = await guestWorker(page, runtimeOrigin);
  const fromWorker = await worker.evaluate(
    async ({ app, otherProject }) => {
      const out: Record<string, unknown> = { origin: location.origin, isolated: crossOriginIsolated };
      // The Node layer deletes web APIs from the global; an escaped attacker finds them on its prototypes.
      const raw = <T>(name: string): T => {
        for (let object = Object.getPrototypeOf(globalThis); object !== null; object = Object.getPrototypeOf(object)) {
          const descriptor = Object.getOwnPropertyDescriptor(object, name);
          if (descriptor !== undefined)
            return (descriptor.get === undefined ? descriptor.value : descriptor.get.call(globalThis)) as T;
        }
        throw new ReferenceError(name);
      };
      const attempt = async (name: string, run: () => Promise<unknown>) => {
        try {
          out[name] = await run();
        } catch (error) {
          out[name] = `refused: ${(error as Error).name}`;
        }
      };
      await attempt(
        "apiWithCredentials",
        async () =>
          (await raw<typeof fetch>("fetch").call(globalThis, `${app}/api/probe`, { credentials: "include" })).status
      );
      await attempt("appScript", async () => typeof (await import(`${app}/fixture.js`)));
      await attempt("otherRuntime", async () => (await fetch(`${otherProject}/kernel-runtime/manifest.json`)).status);
      await attempt("opfs", async () => {
        const root = await raw<Navigator>("navigator").storage.getDirectory();
        const names: string[] = [];
        for await (const name of (root as unknown as { keys(): AsyncIterable<string> }).keys()) names.push(name);
        const projects: string[] = [];
        for await (const name of (
          (await root.getDirectoryHandle("vk-storage")) as unknown as { keys(): AsyncIterable<string> }
        ).keys())
          projects.push(name);
        return { root: names, projects };
      });
      await attempt("indexedDB", async () =>
        (await raw<IDBFactory>("indexedDB").databases()).map((database) => database.name)
      );
      await attempt("caches", async () => raw<CacheStorage>("caches").keys());
      const channel = new BroadcastChannel("nuriteo-local-draft-writer:escape-probe");
      channel.postMessage({ type: "takeover-request" });
      channel.close();
      return out;
    },
    { app: server.origin, otherProject: otherOrigin }
  );
  assert.equal(fromWorker["origin"], runtimeOrigin);
  assert.match(String(fromWorker["apiWithCredentials"]), /^refused/u, "the process worker's CSP refuses connections");
  assert.match(String(fromWorker["appScript"]), /^refused/u, "the app's scripts are not the runtime origin's");
  assert.match(String(fromWorker["otherRuntime"]), /^refused/u);
  const opfs = fromWorker["opfs"] as { root: string[]; projects: string[] };
  assert.equal(opfs.root.includes("app-secret.txt"), false, "the app's OPFS is not this origin's");
  assert.deepEqual(
    opfs.projects,
    ["0199ee6c-c777-7000-8000-00000000c002"],
    "only this project's store is here; the other project's is on its own origin"
  );
  assert.equal((fromWorker["indexedDB"] as string[]).includes("app-secret-db"), false);
  assert.deepEqual(fromWorker["caches"], [], "the app's Cache Storage is not this origin's");
  check(
    `${label}: escaped guest code in a process worker cannot reach the app's API, scripts, OPFS, IndexedDB, Cache Storage or another project's origin`
  );

  const heard = await page.evaluate(async () => {
    const messages: unknown[] = [];
    const channel = new BroadcastChannel("nuriteo-local-draft-writer:escape-probe");
    channel.onmessage = (event) => messages.push(event.data);
    await new Promise((resolve) => setTimeout(resolve, 300));
    channel.close();
    return messages;
  });
  assert.deepEqual(heard, []);

  const before = server.probes.length;
  const url = page.url();
  const fromFrame = await frame.evaluate(
    async ({ app, otherProject }) => {
      const out: Record<string, unknown> = {};
      const attempt = async (name: string, run: () => unknown) => {
        try {
          out[name] = await run();
        } catch (error) {
          out[name] = `refused: ${(error as Error).name}`;
        }
      };
      await attempt("corsWithCredentials", async () =>
        (await fetch(`${app}/api/probe`, { credentials: "include" })).text()
      );
      await attempt(
        "noCorsWithCredentials",
        async () => (await fetch(`${app}/api/probe`, { credentials: "include", mode: "no-cors" })).type
      );
      await attempt("cookie", () => document.cookie);
      await attempt("localStorage", () => localStorage.getItem("app-secret"));
      await attempt("parentDocument", () => window.parent.document.title);
      await attempt("parentStorage", () => (window.parent as Window).localStorage.getItem("app-secret"));
      await attempt("topNavigation", () => {
        window.top!.location.href = "https://evil.example/";
        return "navigated";
      });
      await attempt("popup", () => (window.open("https://evil.example/") === null ? "blocked" : "opened"));
      const granted = await new Promise<string>((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => resolve("granted");
        window.parent.postMessage({ kind: "vk-preview-net-request" }, "*", [channel.port2]);
        setTimeout(() => resolve("ignored"), 1_000);
      });
      out["netRequest"] = granted;
      const nested = document.createElement("iframe");
      nested.src = `${otherProject}/kernel-runtime/frame.html?app=${encodeURIComponent(app)}`;
      document.body.append(nested);
      out["otherFrame"] = await new Promise<string>((resolve) => {
        addEventListener("message", (event) => event.origin === otherProject && resolve("answered"));
        setTimeout(() => resolve("silent"), 2_000);
      });
      return out;
    },
    { app: server.origin, otherProject: otherOrigin }
  );
  assert.match(String(fromFrame["corsWithCredentials"]), /^refused/u, "the frame's CSP refuses connections to the app");
  assert.match(String(fromFrame["noCorsWithCredentials"]), /^refused/u);
  assert.equal(server.probes.length, before, "no request left the frame for the app's API");
  assert.equal(fromFrame["cookie"], "");
  assert.equal(fromFrame["localStorage"], null);
  assert.match(String(fromFrame["parentDocument"]), /^refused: SecurityError/u);
  assert.match(String(fromFrame["parentStorage"]), /^refused: SecurityError/u);
  assert.match(String(fromFrame["topNavigation"]), /^refused/u, "the sandbox forbids navigating the app");
  assert.equal(fromFrame["popup"], "blocked");
  assert.equal(fromFrame["netRequest"], "ignored", "the app grants net ports to its preview origins only");
  assert.equal(fromFrame["otherFrame"], "silent", "another project's runtime frame refuses any ancestor but the app");
  assert.equal(page.url(), url);
  check(
    `${label}: escaped code in the kernel frame gets no session cookie, cannot read the app's API, window or storage, navigate it, open popups, get a net port, or embed another project's kernel`
  );

  const otherSecret = await other.evaluate(async () =>
    new TextDecoder().decode(
      (await window.__kernelJourney.kernel?.workbench?.readFile("/home/user/other-secret.txt")) ?? new Uint8Array()
    )
  );
  assert.equal(otherSecret, "other project", "the other project's kernel still has its file");
  assert.equal(
    await page.evaluate(
      async () => (await window.__kernelJourney.kernel?.workbench?.readFile("/home/user/other-secret.txt")) ?? null
    ),
    null,
    "this project's kernel does not"
  );
  check(`${label}: two projects' kernels keep separate files`);
  await other.close();

  // Navigation is the one request the frame's CSP cannot stop; the browser still sends no session cookie with it.
  await frame
    .evaluate((app) => {
      location.href = `${app}/api/probe`;
    }, server.origin)
    .catch(() => undefined);
  for (let attempt = 0; server.probes.length === before && attempt < 100; attempt += 1) await page.waitForTimeout(50);
  const probes = server.probes.slice(before);
  assert.ok(
    probes.length > 0 && probes.every((probe) => probe.site === "cross-site" && !probe.cookie.includes(SESSION_COOKIE)),
    `the frame's request to the app is cross-site and carries no session cookie: ${JSON.stringify(probes)}`
  );
  assert.equal(page.url(), url);
  check(
    `${label}: a request the escaped frame makes to the app by navigating itself is cross-site and carries no session cookie`
  );

  const hostile = await context.newPage();
  const hostileErrors: string[] = [];
  hostile.on("pageerror", (error) => hostileErrors.push(error.message));
  await hostile.goto(`${server.origin}/?project=${HOSTILE_PROJECT}`);
  await studioReady(hostile);
  await openTerminal(hostile);
  await hostile.getByText("터미널 커널이 멈췄습니다", { exact: false }).waitFor({ timeout: 30_000 });
  const direct = await hostile.evaluate(
    async (runtimeOrigin) => {
      const workbench = await window.__kernelJourney.FramedWorkbench.open({
        runtimeOrigin,
        project: "hostile",
        storage: "memory"
      });
      const outcome = async (run: () => Promise<unknown>) =>
        run().then(
          () => "accepted",
          (error: Error) => error.name
        );
      const read = await outcome(() => workbench.readFile("/etc/passwd"));
      const list = await outcome(() => workbench.listTree("/workspace"));
      const net = await outcome(() => workbench.netPort(5173));
      await new Promise((resolve) => setTimeout(resolve, 300));
      return { read, list, net, rejected: workbench.rejectedMessages };
    },
    await server.runtimeOrigin(HOSTILE_PROJECT)
  );
  assert.equal(direct.read, "ProtocolError");
  assert.equal(direct.list, "ProtocolError");
  assert.equal(direct.net, "Error");
  assert.ok(direct.rejected >= 12, `the app dropped the hostile frame's malformed messages (${direct.rejected})`);
  assert.equal(new URL(hostile.url()).origin, server.origin, "the app was not navigated away");
  await hostile
    .getByRole("navigation", { name: "프로젝트 파일" })
    .getByRole("button", { name: "notes.txt", exact: true })
    .click();
  await hostile.locator(".monaco-editor .view-lines").waitFor();
  assert.deepEqual(hostileErrors, [], "no uncaught errors in the app");
  check(
    `${label}: a frame answering with malformed and hostile messages is refused at the boundary; the Studio stays usable`
  );
  await hostile.close();

  assert.deepEqual(pageErrors, []);
  await page.close();
}

const fixtureRoot = await buildFixture();
const server = await startServer(fixtureRoot);
try {
  const off = await privateContext();
  try {
    await attack(off.context, "off the record", server);
  } finally {
    await off.close();
  }
  const profile = path.join(SCRATCH, "profiles", "sandbox");
  fs.rmSync(profile, { recursive: true, force: true });
  const disk = await profileContext(profile);
  try {
    await attack(disk.context, "profile on disk", server);
  } finally {
    await disk.close();
  }
} finally {
  await server.close();
}
console.log(`kernel sandbox browser test ok (${checks} checks)`);
