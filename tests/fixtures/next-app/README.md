# Next.js fixture

A minimal Next.js 16 App Router project for `pnpm test:next-chrome`
(`packages/browser-host/test/preview/next.test.ts`). It has one page, one client component with
state (`app/counter.tsx`), one Server Action (`app/actions.ts`, called from `app/greeter.tsx`), one
route handler (`app/api/hello/route.ts`), one dynamic page that reads `headers()` and `cookies()`
across an `await` (`app/request/page.tsx`), and a `middleware.ts` for the route handler, which
runs in the edge runtime's sandbox, a vm context. Next 16 prints a notice that the file name is
deprecated in favour of `proxy.ts`; the fixture keeps it because it is the edge runtime's path.

Its scripts are the plain `next dev` and `next build` that `create-next-app` writes. Turbopack's
native binary cannot run on this platform, so the kernel's Node starts Next with
`IS_WEBPACK_TEST=kernel-default`, which Next reads as `--webpack`
(packages/node-layer/src/next-bundler.ts). The tests assert that webpack ran. `next dev --turbopack`
asks for Turbopack, which runs through `@swissspidy/next-turbopack-wasi` once the project installs
it; `tests/fixtures/next-app-turbopack` is this project after that step.

It differs from `create-next-app` in two ways, each on purpose:

- The layout has no `next/font/google`. That module fetches fonts from Google at build and dev
  time, which the network allowlist does not permit.
- There is no Tailwind. `tests/fixtures/next-default-app` has it, with the rest of the default template.

The test installs the project with the real npm in the guest, from a local registry that serves
the tarballs pinned in `tarballs.json`. The tarballs are not in git: Next.js alone is 45 MB.
Fetch them once with the command below. It downloads only what the cache lacks and checks each
tarball against its pinned integrity. The test fails, naming the command, when the cache is incomplete.

```sh
pnpm fetch:test-inputs                                                        # fetch and verify
node packages/module-loader/test/browser/test-inputs.ts --check               # verify only
node packages/module-loader/test/browser/test-inputs.ts --update next-app     # re-pin after a version bump
```

The cache is `tests/fixtures/.inputs/tarballs/`, shared by every pinned fixture, or under
`NURITEO_TEST_INPUTS` when it is set.
`tarballs.json` lists every package npm asks the registry about when it installs on the guest
(Linux, wasm32). Platform packages npm skips there are listed without a tarball.
It also pins `ms@2.1.3`, which is not in `package.json`: `apps/web/test/runtime/kernel-next-browser.test.ts`
adds it in the Studio editor before installing. `--update next-app` resolves from `package.json` and drops
that pin, so add it back after a re-pin.
