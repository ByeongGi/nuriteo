# Next.js fixture, opted into Turbopack

`tests/fixtures/next-app` after a user opts into Turbopack with the line the platform prints when
`next dev --turbopack` or `next build --turbopack` finds no Turbopack build:

```sh
npm pkg set 'overrides.@swissspidy/next-turbopack-wasi.next=$next' && npm install -D @swissspidy/next-turbopack-wasi
```

Only `package.json` and `tarballs.json` live here. `pnpm test:next-turbopack-chrome` runs
`next.test.ts --turbopack`: it writes next-app's files, installs them, checks the message, runs that
line in the guest, and takes the rest of the journey with `--turbopack`. This fixture's pins are its
local registry, so the WASI build and its dependencies install without the network.

`@swissspidy/next-turbopack-wasi` is a community package: Next's napi bindings, Turbopack and SWC,
built for `wasm32-wasip1-threads`. Each build comes from one Next release and names it in its
`package.json` (`sandburg.next`) and as an exact peer dependency on `next`. The newest build,
`16.5.0-sandburg.7`, is Next 16.5.0's, and this project has Next 16.5.1, so a plain
`npm install -D` stops with `ERESOLVE` (peer `next@"16.5.0"`). The override in the line above
accepts the build for this release and keeps accepting it on later installs, which
`--legacy-peer-deps` does not. The platform then prints which Next release the build came from when
Next starts.

Re-pin after a version bump with
`node packages/module-loader/test/browser/next-tarballs.ts --update next-app-turbopack`. The pins
include `next@16.5.0`, which npm never installs here: it reads a packument for the build's peer
range (next-tarballs.ts, peerPins).
