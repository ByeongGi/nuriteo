# Next.js default-template fixture

The project `npx create-next-app@latest --yes` writes (create-next-app 16.5.1: TypeScript, ESLint,
Tailwind CSS 4, App Router, no `src/`, the `@/*` alias, Cache Components and Partial Prefetching on),
for `pnpm test:next-default-chrome` (`packages/browser-host/test/preview/next-default.test.ts`).
The test installs it with the real npm in the guest from a local registry that serves the tarballs
pinned in `tarballs.json`, as `tests/fixtures/next-app/README.md` describes; both fixtures share the
cache.

```sh
node packages/module-loader/test/browser/next-tarballs.ts                            # fetch and verify
node packages/module-loader/test/browser/next-tarballs.ts --update next-default-app  # re-pin
```

The template's own files are unchanged: `app/layout.tsx`, `app/page.tsx`, `app/globals.css`,
`app/favicon.ico`, `public/*.svg`, `next.config.ts`, `eslint.config.mjs`, `tsconfig.json`,
`AGENTS.md` and `.gitignore`. Its `README.md` is replaced by this file, and `next-env.d.ts` is left
out because Next writes it. The rest differs on purpose:

- **`postcss.config.mjs` and `@tailwindcss/postcss`.** The template wires Tailwind only into
  Turbopack (`turbopack.rules` with `@tailwindcss/turbopack`). Turbopack has no build for this
  platform, so Next runs webpack, which ignores those rules: without a PostCSS config the page has
  no utilities, on host Node with `--webpack` as well. The config is the one Tailwind documents for
  Next.js, with one change: `optimize` is a getter, so `@tailwindcss/postcss` keys a fresh state on
  every run. A cached state rescans the project with `@tailwindcss/oxide-wasm32-wasi`'s parallel
  walk, which runs on WASI threads and finds no files under Node's WASI, host Node 24 included; a
  class added after the first compile is never generated, and later CSS edits stop applying (on
  host Node the next request hung for minutes). A fresh state scans synchronously, as a first scan
  does.
- **`lightningcss-wasm`.** `@tailwindcss/node` requires `lightningcss` when it loads, and
  lightningcss has native bindings only. The kernel resolves `lightningcss` to `lightningcss-wasm`
  (packages/module-loader, substitution table), which has to be installed; without it the error
  names the package to install.
- **`geist`.** `next/font/google` fetches from fonts.googleapis.com and fonts.gstatic.com, which
  the network policy refuses. `next dev` logs the refusal and renders with fallback fonts; `next
  build` fails. For the build the test swaps the layout's `Geist` and `Geist_Mono` for the same
  fonts from the `geist` package, which uses `next/font/local`.
- **Test pages.** `app/extras/page.tsx` and `app/extras/counter.tsx` (a client component with
  state, a `NEXT_PUBLIC_` variable, `next/image` with a static import and a public file),
  `app/api/env/route.ts` (a route handler reading a server-only variable) and `public/photo.png`.
  The test writes `.env.local` in the guest.

For the static export the test removes `cacheComponents` and `partialPrefetching`, which Next does
not support with `output: "export"`, and marks the route handler `force-static`.
