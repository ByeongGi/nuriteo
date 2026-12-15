/**
 * The files a new project starts with when the Studio runs on the virtual kernel: the product
 * template, with the package versions that install and run on the kernel's npm and wasm32 Node
 * (docs/design/virtual-kernel.md 8.6). The product template's pnpm-lock.yaml holds markers only
 * the shipped runtime reads, and its native packages (esbuild for Vite 6, the SWC binary for
 * Next 15) fail on wasm32, so this table drops the lockfile and replaces package.json.
 */
import { getProjectTemplate } from "@nuriteo/browser-host/templates";

import type { RuntimeBundleFile, RuntimeStarterTemplate } from "#src/runtime/runtime-adapter.ts";

type StarterChanges = {
  readonly drop: readonly string[];
  readonly replace: Readonly<Record<string, unknown>>;
};

const KERNEL_STARTERS: Record<RuntimeStarterTemplate, StarterChanges> = {
  "vite-react": {
    // The template's vite.config.ts loads @vitejs/plugin-react for React Fast Refresh; without it
    // Vite 8 still compiles TSX but reloads the page on every component edit.
    drop: ["pnpm-lock.yaml"],
    replace: {
      "package.json": {
        name: "vite-react-ts",
        private: true,
        version: "0.0.0",
        type: "module",
        scripts: {
          dev: "vite --host 127.0.0.1",
          build: "vite build",
          preview: "vite preview --host 127.0.0.1"
        },
        dependencies: {
          vite: "8.2.0",
          typescript: "6.0.3",
          react: "18.3.1",
          "react-dom": "18.3.1",
          "lightningcss-wasm": "1.33.0",
          "@vitejs/plugin-react": "6.3.1",
          "@types/react": "18.3.32",
          "@types/react-dom": "18.3.7"
        }
      }
    }
  },
  "next-app": {
    drop: ["pnpm-lock.yaml"],
    replace: {
      "package.json": {
        name: "next-app",
        private: true,
        version: "0.0.0",
        scripts: {
          dev: "next dev",
          build: "next build",
          start: "next start"
        },
        dependencies: {
          next: "16.5.1",
          react: "19.3.1",
          "react-dom": "19.3.1"
        },
        devDependencies: {
          "@types/node": "^20",
          "@types/react": "^19",
          "@types/react-dom": "^19",
          typescript: "^5"
        }
      }
    }
  }
};

export function kernelStarterFiles(template: RuntimeStarterTemplate): RuntimeBundleFile[] {
  const { drop, replace } = KERNEL_STARTERS[template];
  const encoder = new TextEncoder();
  return getProjectTemplate(template).files
    .filter((file) => !drop.includes(file.path))
    .map((file) => {
      const replacement = replace[file.path];
      const text = replacement === undefined ? file.data : `${JSON.stringify(replacement, null, 2)}\n`;
      return { path: file.path, kind: "text" as const, bytes: encoder.encode(text) };
    })
    // materializeBundle takes paths in byte order; every starter path is ASCII.
    .sort((left, right) => (left.path < right.path ? -1 : 1));
}
