/**
 * The files a new project starts with when the Studio runs on the virtual kernel: the product
 * template's kernel variant (packages/browser-host/src/onboarding/templates.ts), the same sources
 * with the packages the kernel's npm installs on wasm32 Node and no pnpm lockfile
 * (docs/design/virtual-kernel.md 10.1).
 */
import { getProjectTemplate } from "@nuriteo/browser-host/templates";

import type { RuntimeBundleFile, RuntimeStarterTemplate } from "#src/runtime/runtime-adapter.ts";

export function kernelStarterFiles(template: RuntimeStarterTemplate): RuntimeBundleFile[] {
  const encoder = new TextEncoder();
  return (
    getProjectTemplate(template, "kernel")
      .files.map((file) => ({ path: file.path, kind: "text" as const, bytes: encoder.encode(file.data) }))
      // materializeBundle takes paths in byte order; every starter path is ASCII.
      .sort((left, right) => (left.path < right.path ? -1 : 1))
  );
}
