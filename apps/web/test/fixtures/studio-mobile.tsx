import React from "react";
import { createRoot } from "react-dom/client";

import { ProjectIdeShell } from "../../src/projects/_components/project-ide-shell.tsx";
import { createRuntimeAdapter } from "../../src/runtime/runtime-adapter.ts";
import type { SubdomainPreviewBridge } from "../../src/runtime/subdomain-preview-bridge.ts";

// Lets the test stand in for the on-screen keyboard: iOS and Android shrink the visual viewport.
const keyboard = new URLSearchParams(location.search).get("keyboard");
if (keyboard !== null) {
  const viewport = Object.assign(new EventTarget(), {
    height: globalThis.innerHeight,
    offsetTop: 0,
    width: globalThis.innerWidth
  });
  Object.defineProperty(globalThis, "visualViewport", { configurable: true, value: viewport });
  Object.assign(globalThis, {
    __openKeyboard(height: number, offsetTop: number) {
      viewport.height = height;
      viewport.offsetTop = offsetTop;
      viewport.dispatchEvent(new Event("resize"));
    }
  });
}

const project = {
  id: "0199ee6c-c777-7000-8000-00000000c002",
  ownerType: "user" as const,
  ownerId: "0199ee6c-c777-7000-8000-00000000c001",
  storageScopeId: "0199ee6c-c777-7000-8000-00000000c001",
  slug: "studio-mobile",
  name: "Studio Mobile",
  templateId: "vite-react" as const,
  state: "active" as const,
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  archivedAt: null,
  version: 1
};

const previewConfiguration = {
  status: "enabled" as const,
  applicationOrigin: location.origin,
  baseDomain: "preview.localhost",
  protocol: location.protocol as "http:" | "https:",
  publicPort: location.port
};

async function createFixturePreviewBridge(options: {
  readonly internalPreviewUrl: string;
}): Promise<SubdomainPreviewBridge> {
  return {
    attach() {},
    async dispose() {},
    hotUpdate() {},
    url: options.internalPreviewUrl
  } as unknown as SubdomainPreviewBridge;
}

function Fixture() {
  return (
    <main className="h-dvh min-w-0 overflow-hidden bg-background text-foreground">
      <ProjectIdeShell
        previewBridgeFactory={createFixturePreviewBridge}
        previewConfiguration={previewConfiguration}
        project={project}
        projectEtag={'"project-v1"'}
        resumeProjectContentLoader={async () => ({
          async resumeProjectContent() {
            throw Object.assign(new Error("fixture project is not saved"), { code: "RESUME_NOT_SAVED" });
          }
        })}
        runtimeFeatureLoader={async () => ({ createRuntimeAdapter })}
        workspaceScope={project.ownerId}
      />
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
