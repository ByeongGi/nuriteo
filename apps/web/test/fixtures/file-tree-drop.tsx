import React, { useState } from "react";
import { createRoot } from "react-dom/client";

import { ProjectFileTree } from "../../src/projects/_components/project-file-tree.tsx";
import {
  planProjectUpload,
  ProjectImportError,
  readUploadCandidates
} from "../../src/projects/_utils/project-file-import.ts";
import type { ProjectUploadCandidate } from "../../src/projects/_utils/project-file-import.ts";

interface DropRecord {
  readonly target: string;
  readonly files?: readonly { readonly path: string; readonly kind: string; readonly size: number }[];
  readonly conflicts?: readonly string[];
  readonly error?: string;
}

declare global {
  interface Window {
    __fileTreeDrop: { drops: DropRecord[]; moves: string[]; uploadTargets: string[] };
  }
}

window.__fileTreeDrop = { drops: [], moves: [], uploadTargets: [] };

const files = [
  { path: "package.json", name: "package.json", kind: "text" as const, sizeBytes: 2 },
  { path: "src/main.ts", name: "main.ts", kind: "text" as const, sizeBytes: 1 },
  { path: "src/lib/util.ts", name: "util.ts", kind: "text" as const, sizeBytes: 1 }
];
const noop = () => undefined;

async function recordDrop(target: string, candidates: Promise<readonly ProjectUploadCandidate[]>): Promise<void> {
  try {
    const read = await readUploadCandidates(await candidates, target);
    const plan = planProjectUpload(files, read.files);
    window.__fileTreeDrop.drops.push({
      target,
      files: read.files.map((file) => ({ path: file.path, kind: file.kind, size: file.bytes.byteLength })),
      conflicts: plan.conflicts
    });
  } catch (error) {
    window.__fileTreeDrop.drops.push({
      target,
      error: error instanceof ProjectImportError ? error.message : String(error)
    });
  }
}

function Fixture() {
  const [canWrite, setCanWrite] = useState(true);
  return (
    <main>
      <button type="button" onClick={() => setCanWrite(false)}>
        읽기 전용으로
      </button>
      <ProjectFileTree
        canWrite={canWrite}
        directories={[]}
        dirtyPaths={new Set()}
        files={files}
        onCopyPath={noop}
        onCreateDirectory={noop}
        onCreateInDirectory={noop}
        onDelete={noop}
        onDropFiles={(target, candidates) => void recordDrop(target, candidates)}
        onMove={(from, target) => window.__fileTreeDrop.moves.push(`${from}->${target}`)}
        onOpenInSplit={noop}
        onPin={noop}
        onRename={noop}
        onSelect={noop}
        onUploadInDirectory={(target) => window.__fileTreeDrop.uploadTargets.push(target)}
      />
    </main>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<Fixture />);
