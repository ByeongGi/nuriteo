import type { RuntimeAdapter } from "../../src/runtime/runtime-adapter.ts";
import type { StudioKernel } from "../../src/runtime/kernel/studio-kernel.ts";

declare global {
  interface Window {
    __kernelJourney: {
      adapter?: RuntimeAdapter;
      kernel?: StudioKernel;
      StudioKernel: typeof StudioKernel;
      workers: string[];
      serviceWorkers: string[];
    };
  }
}

export {};
