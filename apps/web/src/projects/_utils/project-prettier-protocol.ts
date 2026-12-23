/** Messages between the editor and the Prettier worker (project-prettier.worker.ts). */

export type PrettierWorkerRequest =
  | {
      readonly id: number;
      readonly kind: "load-project";
      /** Names the build in later format requests, e.g. `project:3.6.2`. */
      readonly key: string;
      readonly plugins: readonly string[];
      readonly standalone: string;
    }
  | {
      /** `bundled`, or the key of a project build loaded before. */
      readonly build: string;
      readonly id: number;
      readonly kind: "format";
      readonly options: Readonly<Record<string, boolean | number | string>>;
      readonly path: string;
      readonly text: string;
    };

export type PrettierWorkerReply =
  | { readonly id: number; readonly kind: "loaded"; readonly version: string }
  | { readonly id: number; readonly kind: "formatted"; readonly text: string; readonly version: string }
  | {
      readonly id: number;
      readonly kind: "failed";
      readonly message: string;
      readonly line?: number;
      readonly column?: number;
    };
