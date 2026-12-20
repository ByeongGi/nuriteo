# Angular default-starter fixture

What `npx @angular/cli@latest new angular-app --defaults` writes (Angular CLI 22.3.2, Angular 22.3
with the esbuild-based `@angular/build`), for `pnpm test:angular-chrome`
(`packages/browser-host/test/preview/frameworks.test.ts angular`). The guest's real npm installs it
from a local registry that serves the tarballs pinned in `tarballs.json`, as
`tests/fixtures/next-app/README.md` describes.

```sh
pnpm fetch:test-inputs                                                         # fetch and verify
node packages/module-loader/test/browser/test-inputs.ts --update angular-app   # re-pin
```

The starter's files are unchanged except:

- `README.md` is replaced by this file; `.vscode/` is left out.
- **`overrides`** alias `esbuild` to `esbuild-wasm` and `rollup` to `@rollup/wasm-node`, as in
  `tests/fixtures/nuxt-app/README.md`.

The test runs with `NG_BUILD_PARALLEL_TS=0`. Angular's parallel TypeScript compilation moves two
MessagePorts to a Piscina worker that waits for its task in `Atomics.wait`, and a moved port only
travels through the engine, which a blocked worker never reads, so the build hangs at
"Building..." (`docs/release/known-limitations.md`). It runs `npm start` (`ng serve`), edits
`src/app/app.html` (Angular's template HMR, no reload) and `npm run build`.
