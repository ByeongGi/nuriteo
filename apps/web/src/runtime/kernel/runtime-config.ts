import "server-only";

import fs from "node:fs";

import { previewSigningKey } from "#src/lib/preview/config.ts";
import {
  chooseRuntimeSigningKey,
  resolveRuntimeOriginConfiguration,
  RUNTIME_ORIGIN_PROBLEMS
} from "#src/runtime/kernel/runtime-origin.ts";
import type { RuntimeOriginConfiguration } from "#src/runtime/kernel/runtime-origin.ts";

export type VirtualKernelSetup =
  | {
      readonly status: "ready";
      readonly origin: Extract<RuntimeOriginConfiguration, { status: "enabled" }>;
      readonly signingKey: string;
    }
  | { readonly status: "unavailable"; readonly reason: string }
  /** Refused: the server does not start (instrumentation.ts), mints no runtime origin, and answers runtime hosts with 503. */
  | { readonly status: "misconfigured"; readonly problem: string; readonly baseDomain: string | null };

/**
 * The runtime origin and its signing key for NURITEO_VIRTUAL_KERNEL=1, read from the environment
 * and the key files on every call (as previewSigningKey does). "unavailable" happens only in
 * loopback development: no runtime domain or no key at all, and the Studio says it has no kernel.
 * Anything short of a sound configuration elsewhere is "misconfigured", never a weaker kernel.
 */
export function virtualKernelSetup(): VirtualKernelSetup {
  const environment = process.env;
  const origin = resolveRuntimeOriginConfiguration(environment);
  if (origin.status === "not-configured") {
    return origin.development
      ? { status: "unavailable", reason: "NURITEO_RUNTIME_BASE_DOMAIN is not set" }
      : {
          status: "misconfigured",
          problem: "NURITEO_RUNTIME_BASE_DOMAIN is required: a registrable domain of its own with wildcard DNS and TLS",
          baseDomain: null
        };
  }
  if (origin.status === "refused")
    return { status: "misconfigured", problem: RUNTIME_ORIGIN_PROBLEMS[origin.problem], baseDomain: origin.baseDomain };
  const key = chooseRuntimeSigningKey(runtimeSigningKeyFile(environment), previewSigningKey(), origin.development);
  if (key.status === "invalid") return { status: "misconfigured", problem: key.problem, baseDomain: origin.baseDomain };
  if (key.status === "missing")
    return {
      status: "unavailable",
      reason: "neither NURITEO_RUNTIME_SIGNING_KEY_FILE nor NURITEO_PREVIEW_SIGNING_KEY_FILE holds a key"
    };
  return { status: "ready", origin, signingKey: key.key };
}

/** Throws when the virtual kernel is on and misconfigured, so the server refuses to start. */
export function assertVirtualKernelConfiguration(): void {
  if (process.env.NURITEO_VIRTUAL_KERNEL !== "1") return;
  const setup = virtualKernelSetup();
  if (setup.status === "misconfigured")
    throw new Error(
      `NURITEO_VIRTUAL_KERNEL=1 is misconfigured: ${setup.problem} (see deploy/compose/README.md, "Virtual kernel runtime origin")`
    );
  if (setup.status === "unavailable")
    console.warn(`NURITEO_VIRTUAL_KERNEL=1 without a kernel in loopback development: ${setup.reason}`);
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
