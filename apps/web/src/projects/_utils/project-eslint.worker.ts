/**
 * Runs ESLint's Linter off the main thread. The TypeScript parser (and the TypeScript compiler it
 * wraps) loads only when a TypeScript file is first linted.
 */
import js from "@eslint/js";
import { Linter } from "eslint-linter-browserify";
import globals from "globals";

import { lintWithDefaults } from "@/projects/_utils/project-eslint-lint.ts";
import type { EslintLinter } from "@/projects/_utils/project-eslint-lint.ts";
import type { EslintWorkerReply, EslintWorkerRequest } from "@/projects/_utils/project-eslint-protocol.ts";

/** The worker's global scope, typed without the webworker lib, which clashes with the DOM lib. */
const scope = globalThis as unknown as {
  addEventListener(type: "message", listener: (event: MessageEvent<EslintWorkerRequest>) => void): void;
  postMessage(message: EslintWorkerReply): void;
};

const linter = new Linter() as unknown as EslintLinter;
const projectGlobals = { ...globals.browser, ...globals.node };
let typescriptParser: Promise<object> | undefined;

async function handle(request: EslintWorkerRequest): Promise<EslintWorkerReply> {
  try {
    const parser =
      request.language === "typescript" ? await (typescriptParser ??= import("@typescript-eslint/parser")) : undefined;
    const { id, ...body } = request;
    const result = lintWithDefaults({
      globals: projectGlobals,
      linter,
      recommended: js.configs.recommended.rules,
      request: body,
      typescriptParser: parser
    });
    return { id, ignoredRules: result.ignoredRules, kind: "linted", messages: result.messages };
  } catch (error) {
    return { id: request.id, kind: "failed", message: error instanceof Error ? error.message : String(error) };
  }
}

scope.addEventListener("message", (event) => {
  void handle(event.data).then((reply) => scope.postMessage(reply));
});
