# NURITEO

NURITEO is an open-source browser-native development environment. Open a GitHub project or template in the browser, install it, edit it, run it, and follow the result through Preview.

This repository is the self-hosted product. Managed cloud, billing, and phone-home activation are out of scope. On desktop Chrome, a Vite project can be opened, edited, and previewed. Arbitrary npm packages, mobile Safari, Docker in the browser, direct TCP databases, native addons, and arbitrary native binaries are outside the supported set.

한국어 안내: [README.ko.md](./README.ko.md).

## User guide

The user guide is in Korean, under [docs/user](./docs/user/README.md): getting started, creating and importing projects, the Studio, saving and versions, Git, sharing, keyboard shortcuts, and troubleshooting. The app serves the same pages under **도움말** (`/help`).

## Develop

Requirements:

- Node.js 24.17 or newer, below 25
- pnpm 11.15 or newer, below 12
- Rust toolchain 1.97

```bash
pnpm install
pnpm dev
```

`pnpm dev` keeps PostgreSQL and RustFS in containers, rebuilds and restarts Core when Rust sources change, and refreshes Web through Next.js HMR. The app is at `http://127.0.0.1:3000`. Data containers stay after shutdown so the next start is faster. Stop them with `pnpm dev:stack:down`.

The Studio runs projects on the virtual kernel, Node in the browser (desktop Chrome), with no extra setup: runtime origins use `*.runtime.localhost` and a signing key written under `.local/nuriteo-compose`. Set `NURITEO_VIRTUAL_KERNEL=0` for the shipped runtime. `pnpm dev:stack` does the same. Deployments turn the kernel on as `deploy/compose/README.md` ("Virtual kernel runtime origin") describes.

To restart Backend and Web separately, use two terminals. The first prepares PostgreSQL, RustFS, and Core. The second can stop and start Web on its own.

```bash
# Terminal 1: database, object storage, and Core
pnpm dev:backend

# Terminal 2: Next.js Web
pnpm dev:web
```

`pnpm dev:fe` is the same Web-only command as `pnpm dev:web`.

To exercise PostgreSQL, RustFS, Core, and Web with the same boundary as the production images:

```bash
pnpm dev:stack
```

The first run writes development credentials and TLS under `.local/nuriteo-compose`. Read them with `pnpm dev:stack:credentials` and check status with `pnpm dev:stack:status`. `pnpm dev:stack:down` keeps data. `pnpm dev:stack:reset` deletes data and credentials.

Checks:

```bash
pnpm check:workspace
pnpm lint
pnpm format:check
pnpm check:types
pnpm test:web
pnpm test:workspace-runtime
cargo test --workspace
```

Lint with oxlint and format with oxfmt. `pnpm lint:fix` and `pnpm format` apply the fixes; both skip vendored, generated, and fixture files.

The runtime and browser tests take npm packages (Next.js, Vite, and others) from tarballs pinned by version and integrity in each fixture's `tarballs.json` under `tests/fixtures/`. Fetch and verify them once, and after any pin changes:

```bash
pnpm fetch:test-inputs
```

It downloads only what the cache lacks, checks every tarball against its pin, and installs the fixtures that tests read from disk from those tarballs alone. The cache is `tests/fixtures/.inputs/` (git-ignored), or `NURITEO_TEST_INPUTS`. A test whose inputs are missing fails and names this command. `node packages/module-loader/test/browser/test-inputs.ts --check` verifies without downloading; `--update <fixture>` re-pins one fixture against the registry.

To run a CI job the way CI runs it, on Linux, before pushing (needs Podman):

```bash
pnpm ci:local ci-fast typescript-and-unit        # job ids are the keys under `jobs:`
pnpm ci:local ci-integration integration --steps 5-12
```

It copies the working tree into an Ubuntu 24.04 container with the workflow's Node, pnpm, and Rust versions, runs every `run:` step in order, keeps going after a failure, and prints a pass/fail table. Step logs are in the directory it prints first.

## License

NURITEO is released under the [Apache License 2.0](./LICENSE).
