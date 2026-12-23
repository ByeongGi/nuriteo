/**
 * Formats a project file with Prettier in a worker: the project's own Prettier 3 when the virtual
 * kernel's node_modules holds one, the bundled Prettier otherwise, with the project's config.
 */
import { projectPackageReader } from "@/projects/_utils/project-package-files.ts";
import type { ReadPackageFiles } from "@/projects/_utils/project-package-files.ts";
import { prettierConfigProblemMessage, resolvePrettierConfig } from "@/projects/_utils/project-prettier-config.ts";
import type { ReadProjectText, ToolingCopy } from "@/projects/_utils/project-prettier-config.ts";
import { formatMessage } from "#src/i18n/format.ts";
import type { PrettierWorkerReply, PrettierWorkerRequest } from "@/projects/_utils/project-prettier-protocol.ts";

export type PrettierFormatResult =
  | { readonly kind: "formatted"; readonly text: string; readonly engine: PrettierEngine }
  | { readonly kind: "skipped"; readonly message: string }
  | { readonly kind: "failed"; readonly message: string; readonly line?: number; readonly column?: number };

export interface PrettierEngine {
  readonly source: "bundled" | "project";
  readonly version: string;
}

/** The plugins of Prettier 3's browser build the bundled copy also loads, by file. */
const PROJECT_PLUGIN_FILES = ["babel", "estree", "typescript", "postcss", "html", "markdown", "yaml", "graphql"].map(
  (name) => `node_modules/prettier/plugins/${name}.mjs`
);
const PROJECT_MANIFEST = "node_modules/prettier/package.json";
const PROJECT_STANDALONE = "node_modules/prettier/standalone.mjs";

type RequestBody = PrettierWorkerRequest extends infer Request
  ? Request extends unknown
    ? Omit<Request, "id">
    : never
  : never;

let worker: Worker | undefined;
let nextRequestId = 1;
const pending = new Map<number, (reply: PrettierWorkerReply) => void>();
/** The text of the latest format request, for a worker that fails to start. */
let activeCopy: ToolingCopy | undefined;
/** Project builds by `project:<version>`: whether the worker loaded it. */
const projectBuilds = new Map<string, Promise<boolean>>();

function prettierWorker(): Worker {
  if (worker !== undefined) return worker;
  worker = new Worker(new URL("./project-prettier.worker.ts", import.meta.url), { type: "module" });
  worker.addEventListener("message", (event: MessageEvent<PrettierWorkerReply>) => {
    pending.get(event.data.id)?.(event.data);
    pending.delete(event.data.id);
  });
  worker.addEventListener("error", () => {
    for (const resolve of pending.values())
      resolve({ id: 0, kind: "failed", message: activeCopy?.prettierWorkerFailed ?? "Prettier" });
    pending.clear();
    worker?.terminate();
    worker = undefined;
    projectBuilds.clear();
  });
  return worker;
}

function request(body: RequestBody): Promise<PrettierWorkerReply> {
  const id = nextRequestId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    prettierWorker().postMessage({ ...body, id } as PrettierWorkerRequest);
  });
}

export async function formatWithPrettier(input: {
  readonly path: string;
  readonly projectKey: string;
  readonly readText: ReadProjectText;
  readonly text: string;
  readonly copy: ToolingCopy;
}): Promise<PrettierFormatResult> {
  activeCopy = input.copy;
  const config = resolvePrettierConfig(input.path, input.readText);
  switch (config.kind) {
    case "ignored":
      return { kind: "skipped", message: formatMessage(input.copy.prettierIgnored, { path: config.ignorePath }) };
    case "unsupported-file":
      return { kind: "skipped", message: input.copy.prettierUnsupported };
    case "invalid-config":
      return { kind: "failed", message: prettierConfigProblemMessage(config.configPath, config.reason, input.copy) };
    case "ready":
      break;
  }
  const project = await projectBuild(input.projectKey);
  const reply = await request({
    build: project?.key ?? "bundled",
    kind: "format",
    options: config.options,
    path: input.path,
    text: input.text
  });
  if (reply.kind === "formatted")
    return {
      kind: "formatted",
      text: reply.text,
      engine: { source: project === undefined ? "bundled" : "project", version: reply.version }
    };
  if (reply.kind === "failed") {
    return {
      kind: "failed",
      message: `Prettier: ${reply.message}`,
      ...(reply.line === undefined ? {} : { line: reply.line }),
      ...(reply.column === undefined ? {} : { column: reply.column })
    };
  }
  return { kind: "failed", message: input.copy.prettierUnknownReply };
}

/** The project's Prettier 3 browser build, loaded into the worker; undefined to use the bundled one. */
async function projectBuild(projectKey: string): Promise<{ readonly key: string } | undefined> {
  const read = projectPackageReader(projectKey);
  if (read === undefined) return undefined;
  const version = await installedPrettierVersion(read);
  if (version === undefined || !version.startsWith("3.")) return undefined;
  const key = `project:${version}`;
  let loaded = projectBuilds.get(key);
  if (loaded === undefined) {
    loaded = loadProjectBuild(read, key);
    projectBuilds.set(key, loaded);
  }
  return (await loaded) ? { key } : undefined;
}

async function installedPrettierVersion(read: ReadPackageFiles): Promise<string | undefined> {
  try {
    const [manifest] = await read([PROJECT_MANIFEST]);
    if (manifest === null || manifest === undefined) return undefined;
    const parsed: unknown = JSON.parse(manifest.replace(/^\uFEFF/u, ""));
    if (typeof parsed !== "object" || parsed === null || !("version" in parsed)) return undefined;
    return typeof parsed.version === "string" ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

async function loadProjectBuild(read: ReadPackageFiles, key: string): Promise<boolean> {
  try {
    const [standalone, ...plugins] = await read([PROJECT_STANDALONE, ...PROJECT_PLUGIN_FILES]);
    if (typeof standalone !== "string" || plugins.some((plugin) => typeof plugin !== "string")) return false;
    const reply = await request({ key, kind: "load-project", plugins: plugins as string[], standalone });
    return reply.kind === "loaded";
  } catch {
    return false;
  }
}
