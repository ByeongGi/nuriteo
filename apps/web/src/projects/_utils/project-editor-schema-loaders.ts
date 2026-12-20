/**
 * Loads a vendored schema (editor-schemas/) by id. Each is its own chunk, fetched the first time a
 * file it applies to opens, by the editor (JSON) or by the YAML language server's worker.
 */
const SCHEMA_LOADERS: Readonly<Record<string, () => Promise<{ readonly default: unknown }>>> = {
  compose: () => import("@/projects/_utils/editor-schemas/compose.schema.json"),
  dependabot: () => import("@/projects/_utils/editor-schemas/dependabot.schema.json"),
  eslintrc: () => import("@/projects/_utils/editor-schemas/eslintrc.schema.json"),
  "github-action": () => import("@/projects/_utils/editor-schemas/github-action.schema.json"),
  "github-workflow": () => import("@/projects/_utils/editor-schemas/github-workflow.schema.json"),
  package: () => import("@/projects/_utils/editor-schemas/package.schema.json"),
  "pnpm-workspace": () => import("@/projects/_utils/editor-schemas/pnpm-workspace.schema.json"),
  prettierrc: () => import("@/projects/_utils/editor-schemas/prettierrc.schema.json"),
  tsconfig: () => import("@/projects/_utils/editor-schemas/tsconfig.schema.json")
};

export async function loadEditorSchema(id: string): Promise<unknown> {
  const load = SCHEMA_LOADERS[id];
  if (load === undefined) throw new Error(`No vendored schema ${id}`);
  return (await load()).default;
}
