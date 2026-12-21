# Astro default-starter fixture

What `npm create astro@latest -- --template basics` writes (create-astro 5.3.3, Astro 7.5.2, Vite
8.4.4), for `pnpm test:astro-chrome` (`packages/browser-host/test/preview/frameworks.test.ts astro`).
The guest's real npm installs it from a local registry that serves the tarballs pinned in
`tarballs.json`, as `tests/fixtures/next-app/README.md` describes; every pinned fixture shares the cache.

```sh
pnpm fetch:test-inputs                                                       # fetch and verify
node packages/module-loader/test/browser/test-inputs.ts --update astro-app   # re-pin
```

The starter's files are unchanged except:

- `README.md` is replaced by this file, and `.vscode/` is left out.
- **`lightningcss-wasm`** in `dependencies`. Vite 8 minifies CSS with lightningcss, which has
  native bindings only; the kernel resolves it to `lightningcss-wasm`, which has to be installed.
  Without it `npm run build` fails with the message that names `npm install lightningcss-wasm`.

The test runs `npm run dev`, edits `src/components/Welcome.astro` (Astro reloads the page for an
`.astro` edit), `npm run build` and `npm run preview`.
