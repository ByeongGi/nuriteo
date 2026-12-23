/**
 * Formats with Prettier off the main thread: the copy bundled with the app, or the browser build
 * (standalone.mjs and plugins/*.mjs) of the project's own Prettier 3, which the page sends as text
 * and this worker imports from blob URLs. Plugins load on first use.
 */
import type { PrettierWorkerReply, PrettierWorkerRequest } from "@/projects/_utils/project-prettier-protocol.ts";

interface PrettierApi {
  readonly format: (text: string, options: Record<string, unknown>) => Promise<string>;
  readonly version: string;
}

interface LoadedPrettier {
  readonly plugins: readonly object[];
  readonly prettier: PrettierApi;
}

/** The worker's global scope, typed without the webworker lib, which clashes with the DOM lib. */
const scope = globalThis as unknown as {
  addEventListener(type: "message", listener: (event: MessageEvent<PrettierWorkerRequest>) => void): void;
  postMessage(message: PrettierWorkerReply): void;
};

let bundled: Promise<LoadedPrettier> | undefined;
const projectBuilds = new Map<string, Promise<LoadedPrettier>>();

function loadBundled(): Promise<LoadedPrettier> {
  bundled ??= Promise.all([
    import("prettier/standalone"),
    import("prettier/plugins/babel"),
    import("prettier/plugins/estree"),
    import("prettier/plugins/typescript"),
    import("prettier/plugins/postcss"),
    import("prettier/plugins/html"),
    import("prettier/plugins/markdown"),
    import("prettier/plugins/yaml"),
    import("prettier/plugins/graphql")
  ]).then(([prettier, ...plugins]) => ({ plugins, prettier: prettier as unknown as PrettierApi }));
  return bundled;
}

async function importSource(source: string): Promise<object> {
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  try {
    return (await import(/* webpackIgnore: true */ url)) as object;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function loadProjectBuild(key: string, standalone: string, plugins: readonly string[]): Promise<LoadedPrettier> {
  let loading = projectBuilds.get(key);
  if (loading === undefined) {
    loading = Promise.all([importSource(standalone), ...plugins.map(importSource)]).then(([prettier, ...loaded]) => {
      if (prettier === undefined || typeof (prettier as Partial<PrettierApi>).format !== "function")
        throw new Error("not a Prettier build");
      return { plugins: loaded, prettier: prettier as PrettierApi };
    });
    projectBuilds.set(key, loading);
    loading.catch(() => projectBuilds.delete(key));
  }
  return loading;
}

async function handle(request: PrettierWorkerRequest): Promise<PrettierWorkerReply> {
  if (request.kind === "load-project") {
    try {
      const loaded = await loadProjectBuild(request.key, request.standalone, request.plugins);
      return { id: request.id, kind: "loaded", version: loaded.prettier.version };
    } catch (error) {
      return { id: request.id, kind: "failed", message: messageOf(error) };
    }
  }
  const loaded = request.build === "bundled" ? await loadBundled() : await projectBuilds.get(request.build);
  if (loaded === undefined) return { id: request.id, kind: "failed", message: "project Prettier is not loaded" };
  try {
    const formatted = await loaded.prettier.format(request.text, {
      ...request.options,
      filepath: request.path,
      plugins: loaded.plugins
    });
    return { id: request.id, kind: "formatted", text: formatted, version: loaded.prettier.version };
  } catch (error) {
    const start = isRecord(error) && isRecord(error.loc) && isRecord(error.loc.start) ? error.loc.start : undefined;
    return {
      id: request.id,
      kind: "failed",
      message: messageOf(error),
      ...(typeof start?.line === "number" ? { line: start.line } : {}),
      ...(typeof start?.column === "number" ? { column: start.column } : {})
    };
  }
}

function messageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Prettier appends a code frame after the first line; the editor marks the place instead.
  return message.split("\n")[0]?.trim() || message;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

scope.addEventListener("message", (event) => {
  void handle(event.data).then((reply) => scope.postMessage(reply));
});
