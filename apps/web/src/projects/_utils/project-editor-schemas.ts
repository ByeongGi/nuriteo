/**
 * The JSON schemas the editor validates well-known config files with. They are vendored under
 * editor-schemas/ by tooling/vendor-editor-schemas.ts (from SchemaStore and the Compose spec)
 * and loaded on demand, so the editor never fetches a schema from the network. A schema that
 * refers to one outside this list has that reference dropped: the property becomes "anything".
 */

export type EditorSchemaLanguage = "json" | "yaml";

export interface EditorSchema {
  /** The file name under editor-schemas/, without `.schema.json`. */
  readonly id: string;
  /** The schema's URI, what `$ref`s from other schemas name and Monaco/YAML key it by. */
  readonly uri: string;
  /** Where tooling/vendor-editor-schemas.ts downloads it from. */
  readonly source: string;
  /** Project-relative globs (`*` stays within a folder; a pattern without `/` matches the name in any folder). */
  readonly fileMatch: readonly string[];
  /** The editor languages whose files it applies to. */
  readonly languages: readonly EditorSchemaLanguage[];
  /** Schemas its `$ref`s point to, which have to be registered with it. */
  readonly references?: readonly string[];
}

export const EDITOR_SCHEMAS: readonly EditorSchema[] = [
  {
    fileMatch: ["package.json"],
    id: "package",
    languages: ["json"],
    references: ["eslintrc", "prettierrc"],
    source: "https://json.schemastore.org/package.json",
    uri: "https://json.schemastore.org/package.json"
  },
  {
    fileMatch: ["tsconfig.json", "tsconfig.*.json", "jsconfig.json", "jsconfig.*.json"],
    id: "tsconfig",
    languages: ["json"],
    source: "https://json.schemastore.org/tsconfig.json",
    uri: "https://json.schemastore.org/tsconfig"
  },
  {
    fileMatch: [".eslintrc", ".eslintrc.json", ".eslintrc.yml", ".eslintrc.yaml"],
    id: "eslintrc",
    languages: ["json", "yaml"],
    source: "https://json.schemastore.org/eslintrc.json",
    uri: "https://json.schemastore.org/eslintrc.json"
  },
  {
    fileMatch: [".prettierrc", ".prettierrc.json", ".prettierrc.yml", ".prettierrc.yaml"],
    id: "prettierrc",
    languages: ["json", "yaml"],
    source: "https://json.schemastore.org/prettierrc.json",
    uri: "https://www.schemastore.org/prettierrc.json"
  },
  {
    fileMatch: [".github/workflows/*.yml", ".github/workflows/*.yaml"],
    id: "github-workflow",
    languages: ["yaml"],
    source: "https://json.schemastore.org/github-workflow.json",
    uri: "https://json.schemastore.org/github-workflow.json"
  },
  {
    fileMatch: ["action.yml", "action.yaml"],
    id: "github-action",
    languages: ["yaml"],
    source: "https://json.schemastore.org/github-action.json",
    uri: "https://json.schemastore.org/github-action.json"
  },
  {
    fileMatch: [".github/dependabot.yml", ".github/dependabot.yaml"],
    id: "dependabot",
    languages: ["yaml"],
    source: "https://json.schemastore.org/dependabot-2.0.json",
    uri: "https://json.schemastore.org/dependabot-2.0.json"
  },
  {
    fileMatch: [
      "compose.yml",
      "compose.yaml",
      "compose.*.yml",
      "compose.*.yaml",
      "docker-compose.yml",
      "docker-compose.yaml",
      "docker-compose.*.yml",
      "docker-compose.*.yaml"
    ],
    id: "compose",
    languages: ["yaml"],
    source: "https://raw.githubusercontent.com/compose-spec/compose-go/main/schema/compose-spec.json",
    uri: "https://raw.githubusercontent.com/compose-spec/compose-go/main/schema/compose-spec.json"
  },
  {
    fileMatch: ["pnpm-workspace.yaml"],
    id: "pnpm-workspace",
    languages: ["yaml"],
    source: "https://json.schemastore.org/pnpm-workspace.json",
    uri: "https://json.schemastore.org/pnpm-workspace.json"
  }
];

const patternCache = new Map<string, RegExp>();

/** Whether a project-relative path (`a/b/package.json`) matches one of the schema's globs. */
export function matchesSchemaPattern(path: string, pattern: string): boolean {
  let expression = patternCache.get(pattern);
  if (expression === undefined) {
    const body = pattern
      .replace(/^\/+/u, "")
      .split("**")
      .map((part) => part.split("*").map(escapeRegExp).join("[^/]*"))
      .join(".*");
    expression = new RegExp(`(?:^|/)${body}$`, "u");
    patternCache.set(pattern, expression);
  }
  return expression.test(path.replace(/^\/+/u, ""));
}

/** The schema that applies to a file, if any; the first match wins. */
export function editorSchemaForPath(path: string, language: EditorSchemaLanguage): EditorSchema | undefined {
  return EDITOR_SCHEMAS.find(
    (schema) =>
      schema.languages.includes(language) && schema.fileMatch.some((pattern) => matchesSchemaPattern(path, pattern))
  );
}

/** The schema and every schema it refers to, transitively, each once. */
export function editorSchemaWithReferences(schema: EditorSchema): readonly EditorSchema[] {
  const collected = new Map<string, EditorSchema>();
  const visit = (current: EditorSchema) => {
    if (collected.has(current.id)) return;
    collected.set(current.id, current);
    for (const id of current.references ?? []) {
      const reference = EDITOR_SCHEMAS.find((candidate) => candidate.id === id);
      if (reference !== undefined) visit(reference);
    }
  };
  visit(schema);
  return [...collected.values()];
}

export function editorSchemaByUri(uri: string): EditorSchema | undefined {
  return EDITOR_SCHEMAS.find((schema) => schema.uri === uri);
}

/** The `yaml.schemas` setting: each YAML schema's URI and its globs, which the server, like `matchesSchemaPattern`, matches in any folder. */
export function yamlSchemaAssociations(): Readonly<Record<string, readonly string[]>> {
  return Object.fromEntries(
    EDITOR_SCHEMAS.filter((schema) => schema.languages.includes("yaml")).map((schema) => [schema.uri, schema.fileMatch])
  );
}

function escapeRegExp(text: string): string {
  return text.replace(/[$()+.?[\\\]^{|}]/gu, "\\$&");
}

/** A Studio model's project-relative path: its URI path is `/nuriteo/<project key>/<path>`. */
export function projectPathFromModelUri(uriPath: string): string {
  const match = /^\/nuriteo\/[^/]+\/(.*)$/u.exec(uriPath);
  return match?.[1] ?? uriPath.replace(/^\/+/u, "");
}
