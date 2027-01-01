import * as monaco from "monaco-editor";
import React from "react";
import { createRoot } from "react-dom/client";

import { ProjectIdeShell } from "../../src/projects/_components/project-ide-shell.tsx";
import { PROJECT_TEMPLATES } from "../../src/projects/_utils/project-templates.ts";
import { createRuntimeAdapter as createBrowserRuntimeAdapter } from "../../src/runtime/runtime-adapter.ts";
import { StudioKernel } from "../../src/runtime/kernel/studio-kernel.ts";
import { FramedWorkbench } from "../../src/runtime/kernel/kernel-frame.ts";

import "../runtime/kernel-terminal-harness-globals.ts";

window.__kernelJourney = { monaco, StudioKernel, FramedWorkbench, workers: [], serviceWorkers: [] };
const NativeWorker = globalThis.Worker;
class TrackingWorker extends NativeWorker {
  constructor(scriptURL: string | URL, options?: WorkerOptions) {
    super(scriptURL, options);
    window.__kernelJourney.workers.push(new URL(String(scriptURL), location.href).pathname);
  }
}
Object.defineProperty(globalThis, "Worker", { configurable: true, value: TrackingWorker });
const register = navigator.serviceWorker.register.bind(navigator.serviceWorker);
navigator.serviceWorker.register = (url, options) => {
  window.__kernelJourney.serviceWorkers.push(new URL(String(url), location.href).pathname);
  return register(url, options);
};

const query = new URL(location.href).searchParams;
/** `?template=<id>`: a new project from that product template, with no saved content, as a person creates one. */
const template = query.get("template");
const project = {
  id: query.get("project") ?? "0199ee6c-c777-7000-8000-00000000c002",
  ownerType: "user" as const,
  ownerId: "0199ee6c-c777-7000-8000-00000000c001",
  storageScopeId: "0199ee6c-c777-7000-8000-00000000c001",
  slug: "kernel-terminal",
  name: "Kernel Terminal",
  templateId: PROJECT_TEMPLATES.find((entry) => entry.id === template)?.id ?? "vite-react",
  state: "active" as const,
  createdAt: "2026-12-11T00:00:00Z",
  updatedAt: "2026-12-11T00:00:00Z",
  archivedAt: null,
  version: 1
};

const SAVED: Readonly<Record<string, string>> = {
  "package.json": `${JSON.stringify({ name: "vite-smallest", private: true, type: "module", devDependencies: { vite: "8.3.0", "@rolldown/binding-wasm32-wasi": "1.2.19" } }, null, 2)}\n`,
  "index.html":
    '<!doctype html>\n<html><head><title>kernel</title></head><body><div id="app"></div><script type="module" src="/src/main.js"></script></body></html>\n',
  "src/main.js": "document.querySelector('#app').textContent = 'built by vite in the kernel';\n",
  "notes.txt": "first draft\n"
};

/**
 * `?bulkFiles=N&bulkBytes=M` adds N generated source files of M bytes in all, for measuring how
 * a large saved Project opens and syncs into the kernel (kernel-sync-bench.ts).
 */
function bulkFiles(): Record<string, string> {
  const count = Number(query.get("bulkFiles") ?? "0");
  const total = Number(query.get("bulkBytes") ?? "0");
  const files: Record<string, string> = {};
  for (let index = 0; index < count; index += 1) {
    const line = `export const value${index} = ${JSON.stringify("x".repeat(60))};\n`;
    files[`packages/pkg-${index % 40}/src/file-${String(index).padStart(4, "0")}.ts`] = line.repeat(
      Math.max(1, Math.floor(total / count / line.length))
    );
  }
  return files;
}
const BULK = bulkFiles();

const named = document.getElementById("root")?.dataset["runtimeOrigin"];
const runtimeOrigin = named === undefined || query.get("runtime") === "none" ? {} : { runtimeOrigin: named };

const previewConfiguration =
  query.get("preview") === "on"
    ? {
        status: "enabled" as const,
        applicationOrigin: location.origin,
        baseDomain: "preview.localhost",
        protocol: "http:" as const,
        publicPort: location.port
      }
    : { status: "disabled" as const, code: "PREVIEW_WILDCARD_NOT_READY" as const, message: "fixture" };

function Fixture() {
  return (
    <ProjectIdeShell
      previewConfiguration={previewConfiguration}
      project={project}
      projectEtag='"kernel-v1"'
      resumeProjectContentLoader={loadResumeFeature}
      runtimeFeatureLoader={loadRuntimeFeature}
      {...(query.get("kernel") === "off"
        ? {}
        : {
            virtualKernel: {
              ...runtimeOrigin,
              networkGateway: query.get("network") === "on",
              onKernel: (kernel: StudioKernel) => {
                window.__kernelJourney.kernel = kernel;
              }
            }
          })}
      workspaceScope={project.ownerId}
    />
  );
}

async function loadRuntimeFeature() {
  return {
    createRuntimeAdapter() {
      const adapter = createBrowserRuntimeAdapter();
      window.__kernelJourney.adapter = adapter;
      return adapter;
    }
  };
}

async function loadResumeFeature() {
  return {
    async resumeProjectContent() {
      if (template !== null) throw Object.assign(new Error("no saved content"), { code: "RESUME_NOT_SAVED" });
      const encoder = new TextEncoder();
      // A saved bundle lists its paths in UTF-8 order.
      const files = Object.entries({ ...SAVED, ...BULK })
        .sort(([left], [right]) => (left < right ? -1 : 1))
        .map(([path, text]) => ({ path, kind: "text" as const, executable: false, bytes: encoder.encode(text) }));
      const bytes = files.reduce((total, file) => total + file.bytes.byteLength, 0);
      return {
        descriptor: {
          projectId: project.id,
          projectVersion: 3,
          bundleId: "0199ee6c-c777-7000-8000-00000000c005",
          etag: `"content-v3-${"a".repeat(43)}"`,
          checksumAlgorithm: "sha-256" as const,
          checksum: "a".repeat(43),
          physicalBytes: bytes,
          logicalBytes: bytes,
          fileCount: files.length,
          format: "project-bundle-v1" as const,
          downloadUrl: "/fixture/content"
        },
        files
      };
    }
  };
}

createRoot(document.getElementById("root")!).render(<Fixture />);
