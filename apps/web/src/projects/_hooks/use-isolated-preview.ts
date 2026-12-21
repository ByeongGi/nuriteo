"use client";

import { useEffect, useRef, useState } from "react";

import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/ko.ts";
import { createRetryableLazyFeature } from "@/lib/retryable-lazy-feature.ts";
import { temporaryUuidV7 } from "@/lib/temporary-uuid.ts";

import type { PublicPreviewContentError } from "@/published-example/public-preview-content.ts";
import type { RuntimeAdapter, RuntimeBundleFile } from "@/runtime/runtime-adapter.ts";
import type { PreviewOriginConfiguration } from "@/runtime/preview-origin-contract.ts";
import type { SubdomainPreviewBridge } from "@/runtime/subdomain-preview-bridge.ts";

const RUNTIME_BOOT_TIMEOUT_MS = 10_000;
const RUNTIME_RELAY_TIMEOUT_MS = 10_000;
const RUNTIME_MEMORY_LIMIT_BYTES = 512 * 1024 * 1024;

const runtimeFeature = createRetryableLazyFeature(
  () => import("@/runtime/runtime-adapter.ts")
);
const bridgeFeature = createRetryableLazyFeature(
  () => import("@/runtime/subdomain-preview-bridge.ts")
);
const assetFeature = createRetryableLazyFeature(
  () => import("@/runtime/runtime-assets.ts")
);
export type BridgeFeature = Awaited<ReturnType<typeof bridgeFeature.load>>;

interface PublicRuntimeBinding {
  readonly internalProjectIdentity: string;
  readonly internalPreviewUrl: string;
}

export interface IsolatedPreviewBridgeOptions {
  readonly configuration: Extract<PreviewOriginConfiguration, { status: "enabled" }>;
  readonly internalProjectIdentity: string;
  readonly internalPreviewUrl: string;
  onDiagnostic(): void;
  onRecoveryRequired(): void;
}

/** What one isolated, account-free preview runs and how it binds a preview origin. */
export interface IsolatedPreviewSource {
  readonly displayName: string;
  /** Names the thing in messages, in the viewer's language: an example or a project. */
  readonly subject: string;
  loadFiles(signal: AbortSignal): Promise<readonly RuntimeBundleFile[]>;
  bindPreview(bridgeModule: BridgeFeature, options: IsolatedPreviewBridgeOptions): Promise<SubdomainPreviewBridge>;
}

interface IsolatedPreviewInput {
  readonly assetRevision?: string | undefined;
  readonly previewConfiguration: PreviewOriginConfiguration;
  readonly source: IsolatedPreviewSource;
}

type PreviewStatus = "idle" | "loading" | "running" | "stopping";

/**
 * Runs files in a throwaway in-browser runtime behind an isolated preview
 * origin. Nothing is saved and no account credential reaches the preview.
 */
export function useIsolatedPreview({
  assetRevision,
  previewConfiguration,
  source
}: IsolatedPreviewInput) {
  const p = useMessages().projectPanels.preview;
  const adapterRef = useRef<RuntimeAdapter | undefined>(undefined);
  const bridgeRef = useRef<SubdomainPreviewBridge | undefined>(undefined);
  const abortRef = useRef<AbortController | undefined>(undefined);
  const recoveryRef = useRef<Promise<void> | null>(null);
  const operationRef = useRef(0);
  const unmountedRef = useRef(false);
  const [error, setError] = useState<string>();
  const [previewUrl, setPreviewUrl] = useState<string>();
  const [status, setStatus] = useState<PreviewStatus>("idle");

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      operationRef.current += 1;
      abortRef.current?.abort();
      const bridge = bridgeRef.current;
      const adapter = adapterRef.current;
      bridgeRef.current = undefined;
      adapterRef.current = undefined;
      void bridge?.dispose();
      void adapter?.dispose();
    };
  }, []);

  async function startPreview(): Promise<void> {
    if (status !== "idle") return;
    if (previewConfiguration.status === "disabled") {
      setError(previewConfiguration.message);
      return;
    }

    const operation = operationRef.current + 1;
    operationRef.current = operation;
    const abort = new AbortController();
    abortRef.current = abort;
    setError(undefined);
    setStatus("loading");
    let adapter: RuntimeAdapter | undefined;
    let bridge: SubdomainPreviewBridge | undefined;
    try {
      const [runtime, bridgeModule, assets] = await Promise.all([
        runtimeFeature.load(),
        bridgeFeature.load(),
        assetFeature.load()
      ]);
      const [revision, files] = await Promise.all([
        assets.resolveRuntimeAssetRevision(assetRevision, abort.signal, "omit"),
        source.loadFiles(abort.signal)
      ]);
      ensureCurrent(operation, abort.signal);

      const projectId = temporaryUuidV7();
      const storageScopeId = temporaryUuidV7();
      adapter = runtime.createRuntimeAdapter();
      adapterRef.current = adapter;
      const origin = globalThis.location.origin;
      const base = `/runtime/${revision}`;
      await adapter.mount({
        project: {
          id: projectId,
          storageScopeId,
          workspaceScopeId: storageScopeId,
          displayName: source.displayName
        },
        assets: {
          systemWorkerUrl: new URL(`${base}/system-worker.js`, origin),
          processWorkerUrl: new URL(`${base}/process-worker.js`, origin),
          systemWasmUrl: new URL(`${base}/system.wasm`, origin),
          previewServiceWorkerUrl: new URL(`${base}/preview-sw.js`, origin)
        },
        policy: {
          bootTimeoutMs: RUNTIME_BOOT_TIMEOUT_MS,
          relayTimeoutMs: RUNTIME_RELAY_TIMEOUT_MS,
          memoryLimitBytes: RUNTIME_MEMORY_LIMIT_BYTES
        },
        reportDiagnostic(diagnostic) {
          if (!unmountedRef.current && diagnostic.severity === "error") {
            setError(stoppedMessage(source.subject, p));
          }
        }
      });
      ensureCurrent(operation, abort.signal);
      await adapter.workspace.materializeBundle(files);
      const runtimeState = await adapter.workflow.start();
      if (runtimeState.previewUrl === null) throw new Error("Preview URL unavailable");
      ensureCurrent(operation, abort.signal);

      bridge = await createBridge(bridgeModule, {
        internalProjectIdentity: `${storageScopeId}:${projectId}`,
        internalPreviewUrl: runtimeState.previewUrl
      });
      ensureCurrent(operation, abort.signal);
      bridgeRef.current = bridge;
      setPreviewUrl(bridge.url);
      setStatus("running");
    } catch (caught) {
      if (bridge !== undefined && bridgeRef.current !== bridge) void bridge.dispose();
      if (adapter !== undefined && adapterRef.current !== adapter) void adapter.dispose();
      if (!unmountedRef.current && operationRef.current === operation) {
        setError(previewErrorMessage(caught, source.subject, p));
        setStatus("idle");
        setPreviewUrl(undefined);
        await releaseOwnedRuntime();
      }
    } finally {
      if (abortRef.current === abort) abortRef.current = undefined;
    }
  }

  async function stopPreview(): Promise<void> {
    if (status === "idle" || status === "stopping") return;
    operationRef.current += 1;
    abortRef.current?.abort();
    setStatus("stopping");
    setPreviewUrl(undefined);
    await releaseOwnedRuntime();
    if (!unmountedRef.current) setStatus("idle");
  }

  async function releaseOwnedRuntime(): Promise<void> {
    const bridge = bridgeRef.current;
    const adapter = adapterRef.current;
    bridgeRef.current = undefined;
    adapterRef.current = undefined;
    await Promise.allSettled([bridge?.dispose(), adapter?.dispose()]);
  }

  async function createBridge(
    bridgeModule: BridgeFeature,
    binding: PublicRuntimeBinding
  ): Promise<SubdomainPreviewBridge> {
    if (previewConfiguration.status === "disabled") throw new Error("Preview unavailable");
    let created: SubdomainPreviewBridge | undefined;
    created = await source.bindPreview(bridgeModule, {
      configuration: previewConfiguration,
      internalProjectIdentity: binding.internalProjectIdentity,
      internalPreviewUrl: binding.internalPreviewUrl,
      onDiagnostic() {
        if (!unmountedRef.current) setError(stoppedMessage(source.subject, p));
      },
      onRecoveryRequired() {
        if (created !== undefined) recoverPreview(created, bridgeModule, binding);
      }
    });
    return created;
  }

  function recoverPreview(
    staleBridge: SubdomainPreviewBridge,
    bridgeModule: BridgeFeature,
    binding: PublicRuntimeBinding
  ): void {
    if (
      recoveryRef.current !== null
      || bridgeRef.current !== staleBridge
      || adapterRef.current === undefined
      || unmountedRef.current
    ) return;
    const operation = operationRef.current;
    const adapter = adapterRef.current;
    const recovery = (async () => {
      bridgeRef.current = undefined;
      setPreviewUrl(undefined);
      setError(undefined);
      await staleBridge.dispose();
      if (
        unmountedRef.current
        || operationRef.current !== operation
        || adapterRef.current !== adapter
      ) return;
      const nextBridge = await createBridge(bridgeModule, binding);
      if (
        unmountedRef.current
        || operationRef.current !== operation
        || adapterRef.current !== adapter
      ) {
        await nextBridge.dispose();
        return;
      }
      bridgeRef.current = nextBridge;
      setPreviewUrl(nextBridge.url);
    })().catch(() => {
      if (!unmountedRef.current && operationRef.current === operation) {
        setError(p.reconnectFailed);
      }
    }).finally(() => {
      recoveryRef.current = null;
    });
    recoveryRef.current = recovery;
  }

  function ensureCurrent(operation: number, signal: AbortSignal): void {
    if (unmountedRef.current || signal.aborted || operationRef.current !== operation) {
      throw new DOMException("Public Preview startup was cancelled.", "AbortError");
    }
  }

  function attachPreviewFrame(frame: HTMLIFrameElement | null) {
    bridgeRef.current?.attach(frame?.contentWindow ?? null);
  }

  return {
    attachPreviewFrame,
    disabled: previewConfiguration.status === "disabled",
    error,
    previewUrl,
    startPreview,
    status,
    stopPreview
  };
}

type PreviewMessages = Messages["projectPanels"]["preview"];

function stoppedMessage(subject: string, p: PreviewMessages): string {
  return formatMessage(p.stopped, { subject });
}

const CONTENT_ERROR_KEYS = {
  PUBLIC_PREVIEW_CONTENT_UNAVAILABLE: "unavailable",
  PUBLIC_PREVIEW_INTEGRITY_FAILED: "integrity",
  PUBLIC_PREVIEW_LIMIT_EXCEEDED: "tooLarge"
} as const satisfies Partial<Record<string, keyof PreviewMessages>>;

function previewErrorMessage(error: unknown, subject: string, p: PreviewMessages): string {
  const code = (error as Partial<PublicPreviewContentError> | undefined)?.code;
  const key = code !== undefined && Object.hasOwn(CONTENT_ERROR_KEYS, code) ? CONTENT_ERROR_KEYS[code as keyof typeof CONTENT_ERROR_KEYS] : "failed";
  return formatMessage(p[key], { subject });
}
