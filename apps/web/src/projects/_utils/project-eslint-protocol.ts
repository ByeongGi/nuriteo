/** Messages between the editor and the ESLint worker (project-eslint.worker.ts). */
import type { EslintFileLanguage, EslintRuleSetting } from "@/projects/_utils/project-eslint-config.ts";
import type { EslintLintMessage } from "@/projects/_utils/project-eslint-markers.ts";

export interface EslintWorkerRequest {
  readonly id: number;
  readonly jsx: boolean;
  readonly language: EslintFileLanguage;
  readonly path: string;
  readonly rules: Readonly<Record<string, EslintRuleSetting>>;
  readonly sourceType: "commonjs" | "module";
  readonly text: string;
}

export type EslintWorkerReply =
  | {
      readonly id: number;
      readonly kind: "linted";
      readonly messages: readonly EslintLintMessage[];
      readonly ignoredRules: readonly string[];
    }
  | { readonly id: number; readonly kind: "failed"; readonly message: string };
