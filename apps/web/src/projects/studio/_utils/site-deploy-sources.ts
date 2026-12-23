import { OUTPUT_DIRECTORY_CANDIDATES, filesUnder } from "@/projects/studio/_utils/site-deploy.ts";
import type { DeployableFile } from "@/projects/studio/_utils/site-deploy.ts";

/** The slice of the kernel workbench a deploy uses (kernel-frame.ts FramedWorkbench). */
export interface DeployWorkbench {
  openTerminal(options: { cols: number; rows: number; cwd?: string; env?: readonly string[] }): Promise<DeployTerminal>;
  listTree(root: string): Promise<ReadonlyArray<{ readonly path: string; readonly kind: "file" | "directory" }>>;
  readFile(path: string): Promise<Uint8Array | null>;
}

export interface DeployTerminal {
  readonly exited: Promise<{ readonly kind: string; readonly code?: number }>;
  onOutput(listener: (bytes: Uint8Array) => void): () => void;
  input(data: string): void;
  close(): Promise<void>;
}

const WORKSPACE = "/workspace";
const MAX_LOG_CHARACTERS = 64_000;
const BUILD_TIMEOUT_MS = 15 * 60_000;

export interface BuildResult {
  readonly ok: boolean;
  readonly log: string;
}

/**
 * Runs `command` in a fresh shell in the kernel's /workspace and waits for it
 * to exit. The log is capped so a noisy build cannot grow without bound.
 */
export async function runKernelBuild(
  workbench: DeployWorkbench,
  command: string,
  env: readonly string[],
  onLog: (log: string) => void,
  timeoutMs = BUILD_TIMEOUT_MS
): Promise<BuildResult> {
  const terminal = await workbench.openTerminal({ cols: 120, rows: 40, cwd: WORKSPACE, env });
  const decoder = new TextDecoder();
  let log = "";
  const stop = terminal.onOutput((bytes) => {
    log = `${log}${decoder.decode(bytes, { stream: true })}`.slice(-MAX_LOG_CHARACTERS);
    onLog(log);
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    terminal.input(`${command}; exit $?\n`);
    const status = await Promise.race([
      terminal.exited,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("build timed out")), timeoutMs);
      })
    ]);
    return { ok: status.kind === "exited" && status.code === 0, log };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    stop();
    await terminal.close();
  }
}

/** The first known build folder that holds an index.html in the kernel's workspace. */
export async function detectKernelOutputDirectory(workbench: DeployWorkbench): Promise<string | undefined> {
  for (const candidate of OUTPUT_DIRECTORY_CANDIDATES) {
    if ((await workbench.readFile(`${WORKSPACE}/${candidate}/index.html`).catch(() => null)) !== null) return candidate;
  }
  return undefined;
}

/** Every file under the output directory in the kernel's workspace. */
export async function readKernelOutput(workbench: DeployWorkbench, directory: string): Promise<DeployableFile[]> {
  const root = directory === "." ? WORKSPACE : `${WORKSPACE}/${directory}`;
  const entries = await workbench.listTree(root);
  const files: DeployableFile[] = [];
  for (const entry of entries) {
    if (entry.kind !== "file") continue;
    const bytes = await workbench.readFile(`${root}/${entry.path}`);
    if (bytes !== null) files.push({ path: entry.path, bytes });
  }
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

/** The output directory from the shipped runtime's workspace export. */
export function readWorkspaceOutput(
  exported: readonly { readonly path: string; readonly bytes: Uint8Array }[],
  directory: string
): DeployableFile[] {
  return filesUnder(directory, exported);
}
