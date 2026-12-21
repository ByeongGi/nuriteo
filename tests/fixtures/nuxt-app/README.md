# Nuxt default-starter fixture

What `npm create nuxt@latest -- --template=minimal` writes (create-nuxt 4.2.0, Nuxt 4.7 on Vite and
Nitro), for `pnpm test:nuxt-chrome` (`packages/browser-host/test/preview/frameworks.test.ts nuxt`).
The guest's real npm installs it from a local registry that serves the tarballs pinned in
`tarballs.json`, as `tests/fixtures/next-app/README.md` describes.

```sh
pnpm fetch:test-inputs                                                      # fetch and verify
node packages/module-loader/test/browser/test-inputs.ts --update nuxt-app   # re-pin
```

The starter's files are unchanged except:

- `README.md` is replaced by this file.
- **`overrides`** alias `esbuild` to `esbuild-wasm` and `rollup` to `@rollup/wasm-node`. Nuxt
  depends on both directly; esbuild's install script refuses `linux wasm32` ("Unsupported
  platform"), and the module service's substitution cannot run before npm does. The resolver
  takes an aliased package as it is (`docs/release/known-limitations.md`).
- **`lightningcss-wasm`** in `dependencies`, for `vite build`'s CSS minifier (as in
  `tests/fixtures/astro-app/README.md`).

The test runs `npm run dev`, edits `app/app.vue` (Vue HMR, no reload), `npm run build` and
`npm run preview` (the Nitro server in `.output/`).
