import type { RuntimeAdapter } from "../../src/runtime/runtime-adapter.ts";
import type { StudioKernel } from "../../src/runtime/kernel/studio-kernel.ts";
import type { FramedWorkbench } from "../../src/runtime/kernel/kernel-frame.ts";

declare global {
  interface Window {
    __kernelJourney: {
      /** The editor's Monaco, for reading its models and their diagnostics. */
      monaco: typeof import("monaco-editor");
      adapter?: RuntimeAdapter;
      kernel?: StudioKernel;
      StudioKernel: typeof StudioKernel;
      FramedWorkbench: typeof FramedWorkbench;
      workers: string[];
      serviceWorkers: string[];
    };
  }
}

export {};
