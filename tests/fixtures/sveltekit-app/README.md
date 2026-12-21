# SvelteKit default-starter fixture

What `npx sv create --template minimal --types ts --no-add-ons` writes (sv 1.11.0, SvelteKit 3.5.3,
Svelte 5, Vite 8.4.4), for `pnpm test:sveltekit-chrome`
(`packages/browser-host/test/preview/frameworks.test.ts sveltekit`). The guest's real npm installs
it from a local registry that serves the tarballs pinned in `tarballs.json`, as
`tests/fixtures/next-app/README.md` describes.

```sh
pnpm fetch:test-inputs                                                           # fetch and verify
node packages/module-loader/test/browser/test-inputs.ts --update sveltekit-app   # re-pin
```

The starter's files are unchanged except:

- `README.md` is replaced by this file, and `.vscode/` is left out. The starter's `.npmrc`
  (`engine-strict=true`) stays; the test adds the registry line.
- **`lightningcss-wasm`** in `devDependencies`, for `vite build`'s CSS minifier (as in
  `tests/fixtures/astro-app/README.md`).

`adapter-auto` finds no supported platform and builds with its defaults, which `vite preview`
serves. The test runs `npm run dev`, edits `src/routes/+page.svelte` (hot-replaced),
`npm run build` and `npm run preview`.
