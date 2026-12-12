import "server-only";

import fs from "node:fs";

import { previewSigningKey } from "#src/lib/preview/config.ts";
import { chooseRuntimeSigningKey, resolveRuntimeOriginConfiguration } from "#src/runtime/kernel/runtime-origin.ts";
import type { RuntimeOriginConfiguration } from "#src/runtime/kernel/runtime-origin.ts";

export type VirtualKernelSetup =
  | { readonly status: "ready"; readonly origin: Extract<RuntimeOriginConfiguration, { status: "enabled" }>; readonly signingKey: string }
  | { readonly status: "unavailable" };

/**
 * The runtime origin and its signing key for NURITEO_VIRTUAL_KERNEL=1, read from the environment
 * and the key files on every call (as previewSigningKey does). "unavailable": this deployment
 * has no kernel and the Studio says so.
 */
export function virtualKernelSetup(): VirtualKernelSetup {
  const environment = process.env;
  const origin = resolveRuntimeOriginConfiguration(environment);
  if (origin.status !== "enabled") return { status: "unavailable" };
  const key = chooseRuntimeSigningKey(runtimeSigningKeyFile(environment), previewSigningKey(), origin.development);
  return key.status === "ok" ? { status: "ready", origin, signingKey: key.key } : { status: "unavailable" };
}

/** NURITEO_RUNTIME_SIGNING_KEY_FILE's content: null when the variable is unset, undefined when it names no readable key file. */
function runtimeSigningKeyFile(environment: NodeJS.ProcessEnv): string | null | undefined {
  const file = environment.NURITEO_RUNTIME_SIGNING_KEY_FILE;
  if (file === undefined || file === "") return null;
  if (!file.startsWith("/") || file.length > 512) return undefined;
  try {
    return fs.readFileSync(file, { encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
}
