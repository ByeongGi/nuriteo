/**
 * Runs once when the Next server starts. With NURITEO_VIRTUAL_KERNEL=1, a runtime origin that would
 * share a site with the app, or a missing or reused runtime signing key, stops the process here
 * instead of serving a kernel with weaker isolation (runtime-config.ts). Next only logs a throwing
 * hook and then answers every request with 500, so the hook exits for the supervisor to see.
 * Without the flag it does nothing.
 */
export async function register(): Promise<void> {
  if (process.env.NURITEO_VIRTUAL_KERNEL !== "1") return;
  // The import sits inside this branch so the edge build of this file, which `next dev` also
  // compiles, drops it: runtime-config.ts reads key files with node:fs.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { assertVirtualKernelConfiguration } = await import("#src/runtime/kernel/runtime-config.ts");
    try {
      assertVirtualKernelConfiguration();
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    }
  }
}
