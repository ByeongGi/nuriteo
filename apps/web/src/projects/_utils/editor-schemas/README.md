# Editor schemas

JSON schemas the Studio editor validates well-known config files with (package.json, tsconfig,
ESLint and Prettier configs, GitHub Actions workflows and actions, Dependabot, Docker Compose,
pnpm-workspace.yaml). They are loaded on demand and never fetched at runtime.

Do not edit them by hand. `tooling/vendor-editor-schemas.ts` downloads them from the sources listed
in `../project-editor-schemas.ts`, rewrites references between them and drops references to schemas
that are not vendored.

Licenses: the SchemaStore schemas (all but `compose.json`) are from https://github.com/SchemaStore/schemastore,
Apache License 2.0. `compose.json` is the Compose Specification schema from
https://github.com/compose-spec/compose-go, Apache License 2.0.
