# Known limitations

NURITEO Core is the self-hosted edition. Managed cloud, billing, license keys, and phone-home activation are out of scope.

The supported path is desktop Chrome: open a Vite or Next.js project, install its declared packages with npm, edit, and preview. The Studio runs projects on the virtual kernel (Node in the browser) by default in local development (`pnpm dev`, `pnpm dev:stack`). A Compose or Helm deployment turns it on with `compose.virtual-kernel.yaml` or `virtualKernel.enabled`, once a separate runtime domain has wildcard DNS and TLS (`deploy/compose/README.md`, "Virtual kernel runtime origin"). Without the kernel the Studio runs the shipped runtime.

Virtual kernel and runtime choice:

- A new project's packages depend on the runtime it was created on. On the kernel the product templates install Vite 8 and Next.js 16 with npm; on the shipped runtime they keep Vite 6, Next.js 15.5.26 and a pnpm lockfile the shipped runtime reads. A project saved on one runtime and opened on the other keeps its own `package.json`, so it may not install there: change the versions in `package.json` (for the kernel, as in `getProjectTemplate(id, "kernel")`) and delete the old lockfile.
- The kernel has npm, not pnpm or Yarn.
- The Vite + Vue, Vite + Svelte, Vite + TypeScript and Node.js + Express templates run only on the kernel; with the kernel off the new-project form does not offer them, and a project made from one says so when it opens.
- `node --watch` restarts a program when a CommonJS file it loaded changes, but not an ES module it imported statically: the browser links those modules and does not report them to watch mode. Name the directories to watch with `--watch-path` (the Express template's `npm run dev` does).
- Packages with native binaries run only where a wasm build exists and npm or the kernel's substitution table selects it (`docs/design/virtual-kernel.md`, 8.6).

These are outside the supported path:

- arbitrary npm packages
- the virtual kernel on iOS and iPadOS Safari (see "Phones, tablets and iOS Safari")
- Docker in the browser
- direct TCP databases
- native addons
- arbitrary native binaries

The Studio terminal runs one of two shells. With the virtual kernel on (`NURITEO_VIRTUAL_KERNEL=1`) it is a POSIX `sh` on a kernel PTY with the whole sh grammar and job control, including ^Z. Without the kernel it is a smaller shell: it runs pipelines, `&&`, `||`, `;`, `cmd &` jobs with `jobs`, `fg`, `bg`, `kill %n` and `wait`, `$(...)` and backquotes, `$NAME`, the redirections `>`, `>>`, `<`, `2>&1`, `&>`, and here-documents. It does not run `{ ...; }` blocks, `( ... )` subshells, `if`/`for`/`while`, `$((...))`, `${NAME:-...}` operators or globs, and reports them with `ERR_NURITEO_UNSUPPORTED_SHELL_SYNTAX`. Its jobs cannot be stopped: ^Z does nothing there, and `bg` only reports that the job already runs. Both shells complete with Tab and keep a per-project command history across sessions.

The Studio editor is Monaco, not VS Code: VS Code extensions do not install or run (`docs/design/editor-language-services.md`). Language support is built in: TypeScript and JavaScript, CSS/SCSS/Less, HTML, JSON and YAML with completion and diagnostics, Markdown outlines, and highlighting with HTML completion for Vue, Svelte and Astro (no type checking inside `.vue`, `.svelte` or `.astro` files). JSON and YAML are validated only against the bundled schemas (package.json, tsconfig/jsconfig, ESLint and Prettier configs, GitHub Actions workflows and actions, Dependabot, Docker Compose, pnpm-workspace.yaml); a file's own `$schema` URL is not fetched. Keybindings can be switched to Vim or Emacs, and a VS Code colour theme JSON file can be imported; semantic token colours and icon themes in it are ignored.

Rollback of a published SDK asset set switches the channel pointer. It does not rewrite an installed database. Database changes move forward only.

A Project holds at most 2,500 files, 16 MiB per file and 128 MiB in total, with paths of at most 512 UTF-8 bytes, 32 levels and 255 bytes per name. These are the `defaults` of `compat/project-bundle-admission-v1.json`: the server admits a saved bundle within them, and Studio opens, edits and saves any Project within them (`packages/workspace-runtime/src/project-limits.ts` holds the browser side; tests on both sides check it against that file). A Save, a zip import, a Git import and the virtual kernel's workspace sync all use the same limits. A file the terminal writes past them (a binary file, a file over 16 MiB, or one that would take the Project past 2,500 files or 128 MiB) stays in the kernel's `/workspace` and is not saved; Studio lists it.

Opening the largest Projects costs browser memory. Measured in headless Chromium on an Apple M-series Mac with a Project of 2,000 files and 100 MiB (a 104 MiB bundle; `pnpm --filter @nuriteo/web test:large-project-browser`): the Studio opened it in 2.4 to 4.1 s, an edit and a multipart Save (7 parts) took about 4.2 s, and the renderer processes held about 1.05 GiB once it was open (about 440 MiB for a 30-file Project), with a peak near 1.3 GiB during the Save. The page held about 270 MiB of file bytes and 43 MiB of JavaScript heap after a full collection: the workspace keeps more than one copy of each file. With the virtual kernel on (`pnpm --filter @nuriteo/web bench:kernel-sync`, Chrome with an on-disk profile), copying the same Project into the kernel's OPFS-backed `/workspace` took about 0.9 s after the terminal opened (2.2 s from navigation), a reload compared both sides and was ready in 1.5 s, and one editor edit reached the kernel in under 10 ms. Plan on a desktop browser with at least 2 GB of free memory for Projects near the limit.

Files brought in from a computer, as a zip for a new Project or dropped on the Studio file tree, follow the same Project limits; the zip itself may be up to 256 MiB. `node_modules` and `.git` are not imported, and symbolic links, encrypted zips, and ZIP64 archives are refused. A Project zip download holds the files the browser workspace holds, within the same limits.

Opening a repository URL (`/github/<owner>/<repo>[/tree/<ref>/<path>]`, `/gitlab/<group...>/<repo>[/-/tree/<ref>/<path>]`) creates a new Project from one branch or tag. Core fetches it server-side at depth 1, anonymously unless the user linked a credential for a registered provider. Limits:

- The files kept after `.nuriteoignore` and the system exclusions must fit the Project limits above: 2,500 files, 16 MiB per file, 128 MiB in total, paths of at most 512 bytes and 32 levels, NFC names. Core checks this before it stores anything and refuses a larger tree with HTTP 413, or a path it cannot hold with a 422 `UNSUPPORTED_PATH` field error; the web app shows the reason in Korean and suggests opening a subdirectory. Before filtering, a fetched tree may hold up to 2,500 files and 256 MiB. The fetch itself is bounded to 512 MB and the Git operation timeout (30 s by default). The same check runs on a Git import into an existing Project and on a pull.
- Commit SHAs are not accepted as refs, and file (`/blob/`) URLs are not opened.
- Symlinks and submodules are left out of the Project.
- The Project is bound to the remote for pull and push only when it holds a whole branch of an administrator-registered provider. Tags, subdirectories, trees with left-out entries, and the built-in public github.com/gitlab.com origin open as unlinked copies.
- `/gitlab/` uses the first active GitLab provider an administrator registered, or gitlab.com when there is none. A registered but disabled github.com or gitlab.com provider blocks the built-in fallback.

The editor formats with Prettier and lints with ESLint in browser workers on the app's origin, where project code does not run:

- Prettier uses the project's own Prettier 3 when the virtual kernel's `node_modules` holds one, and the bundled Prettier otherwise. Prettier 2 and Prettier plugins (for example `prettier-plugin-tailwindcss`) are not loaded. A config written as JavaScript is read only when it exports an object literal; TOML configs and shared config packages are reported instead of applied. Svelte and Astro files have no formatter: Prettier needs plugins for them, and it replaces Monaco's HTML formatter.
- ESLint runs the bundled Linter, not the project's `eslint` from `node_modules`: the kernel offers interactive shells only, with no way to run a command and read its output. Projects that use ESLint (a config file or the `eslint` dependency) get the recommended core rules as warnings, plus the core-rule settings, `files` and `ignores` their config states literally. Imported shared configs, plugins and type-aware rules are not applied.

## Phones, tablets and iOS Safari

The Studio picks a layout from the screen (`apps/web/src/projects/studio/_utils/studio-layout.ts`):

- Tablet (768px or wider with a touch pointer): the desktop panes, with controls at least 44px tall, wide splitter grips, long press for the file tree menu, and the Studio sized to the visual viewport while the on-screen keyboard is open. File tree rows are not draggable on touch screens; move a file with **이름 변경** instead.
- Phone (narrower than 768px): one pane at a time under a bottom tab bar (파일, 편집, 미리보기, 터미널). Files open view-only (Monaco `readOnly` with `domReadOnly`, so a tap does not raise the keyboard) until the user turns on **편집**. Focus mode and the split editor are not offered.
- Monaco on touch screens uses its textarea input path (`editContext: false`), turns off hover cards, drag-and-drop of selections, sticky scroll and the minimap, and on phones also the glyph margin and folding, and wraps lines.

What is tested: `pnpm --filter @nuriteo/web test:studio-mobile-browser` runs the Studio on the shipped runtime in Chromium (Pixel 7, an 820px touch screen, desktop) and in Playwright's WebKit (iPhone 15, iPad portrait and landscape). `test:mobile-pages-browser` checks that sign-in, the project list, project settings, account settings and help do not scroll sideways at 375px and on iPhone 15. Playwright's WebKit is the macOS WebKit engine with a mobile viewport and user agent; it is not iOS Safari, and no real iPhone or iPad was used. Typing in Monaco with an iOS software keyboard, IME composition (Korean), and the xterm terminal with an iOS keyboard are not verified.

What the virtual kernel needs, measured by `test:webkit-kernel-capabilities` (Playwright WebKit 26.6 vs Chromium, a cross-origin-isolated app page framing a runtime origin of another site with `allow="cross-origin-isolated"` and the Studio's sandbox):

| Requirement | Chromium | Playwright WebKit |
| --- | --- | --- |
| `crossOriginIsolated` and `SharedArrayBuffer` in the runtime frame (COOP `same-origin`, COEP `require-corp`) | yes | yes |
| `Atomics.wait` in a worker | yes | yes |
| OPFS `createSyncAccessHandle` in a worker of the runtime frame | yes | yes with a profile on disk; an ephemeral (private) context fails `getDirectory()` with `UnknownError` |
| Web Locks | yes | yes |
| Service worker registered from the runtime frame | yes | yes |
| Shared `WebAssembly.Memory` with a 4 GiB maximum, how many per page | 32 (probe limit) | 15 |
| Shared `WebAssembly.Memory` with a 256 MiB maximum, how many per page | 64 (probe limit) | 64 (probe limit) |

So the engine has every primitive the kernel's channels and storage use. What still keeps the kernel to desktop Chrome:

- Address space. The kernel runs one wasm instance per process plus shared helpers, and Chrome reserves about 8 GiB per wasm memory (`docs/design/virtual-kernel.md`, "렌더러의 예약 한도"). WebKit stopped at 15 memories with a 4 GiB maximum on macOS; iOS gives a web content process far less virtual and physical memory and kills the tab when it goes over. An `npm install` plus a Vite or Next dev server has not been run on WebKit.
- Storage. An ephemeral WebKit session had no OPFS in the probe; if Safari's private browsing behaves the same, the kernel cannot keep a project there. WebKit's tracking prevention also deletes script-written storage of a site the user has not visited for seven days, which would drop the kernel's `node_modules`.
- Not tested: the kernel itself (`test:kernel-*-chrome`) has only been run in Chrome; third-party storage partitioning of the runtime frame on iOS; background tabs, which iOS suspends, stopping dev servers.

Without the kernel, iOS and iPadOS Safari get the shipped runtime: the Studio opens, edits and previews a project in Playwright WebKit without page errors.

## Meta-frameworks in the virtual kernel

The default starters of Astro, SvelteKit, Nuxt, React Router v7 (the successor of Remix) and Angular install, run `dev` with an applied edit, and build inside the kernel (`pnpm test:<name>-chrome`, fixtures in `tests/fixtures/<name>-app`). Each needs some setup a project on a computer does not:

- **Vite 8 builds need `lightningcss-wasm`** in the project's dependencies. `vite build` minifies CSS with Lightning CSS, whose native package has no `wasm32` build. Astro, SvelteKit, Nuxt and React Router builds fail with "lightningcss-wasm is not installed" without it.
- **Nuxt and Angular need npm `overrides` aliases**: `"esbuild": "npm:esbuild-wasm@<version>"` and `"rollup": "npm:@rollup/wasm-node@<version>"`. Both depend on esbuild directly, and esbuild's install script exits with "Unsupported platform: linux wasm32 LE", which fails the whole `npm install` before the kernel can substitute the package.
- **Angular needs `NG_BUILD_PARALLEL_TS=0`.** Parallel TypeScript compilation sends two `MessagePort`s to a Piscina worker that waits for tasks in `Atomics.wait`. A message that moves a port only travels through the browser engine, which a blocked worker never reads, so `ng build` and `ng serve` stop at "Building...". Messages that move only `ArrayBuffer`s reach such a worker.
- **Next.js on Turbopack** still needs the community `@swissspidy/next-turbopack-wasi` build; its version must match Next's minor version.

Realtime collaboration (`docs/design/realtime-collaboration.md`) shares the text of open files and cursors between signed-in members of a project. Limits:

- Rooms live in one Core process. Run a single Core replica, or route every realtime request for a project to the same replica; there is no cross-replica fan-out.
- Only file text is shared. Creating, renaming, deleting and uploading files, the terminal, the preview and installed packages stay per person; a save by one collaborator does not refresh the others' file trees, and their next save asks whether to keep their content or open the server's.
- The first collaborator with write access to open a file supplies its text; a later collaborator's different local draft of that file is replaced.
- If everyone leaves a file and someone reopens it, edits a disconnected collaborator made before it reconnects stay in that collaborator's local draft only.
- Share-link viewers and embeds (`/embed/`) see the last saved files, not live edits; neither joins a room.
- Up to 32 members and 64 open files per project room, 32 files per connection, 8 connections per user, 8 MiB per shared file.

Network gateway (`docs/design/network.md`) lets programs in the virtual kernel reach servers outside the browser. It is off by default. Limits:

- An operator turns it on and names what it may reach; the Helm chart has no values for it yet. The chart's NetworkPolicy is off by default; where it is on, it also has to let Core out.
- The Studio does not ship `curl`, `git`, `pip` or `apk`, and its terminal cannot become root, so a user cannot run `apk add` there yet.
- Connections leave from the server's IP address, shared by every user. Allowed destinations can receive anything a project holds.
- Host rules are enforced by address, so names that share a CDN address are reachable together, and denying a name does not stop a connection to its address.
- Every user with the write role on any project can use it, under one set of rules. Limits are counted in each Core process, and the hourly data limit in fixed hours.
- The Node.js layer still resolves names to its own stand-in addresses: Node programs reach outside servers by name only through the npm and fonts relay, not the gateway.
- No incoming connections, ping, raw sockets or multicast, and DNS answers only A and AAAA.
- Limits are counted per Core process, and a lost WebSocket resets every connection on it.

Static site deployments (Studio **배포**, see `docs/user/deploy.md`):

- Nuriteo hosting needs `NURITEO_SITES_BASE_URL`, a wildcard DNS record and a wildcard certificate on a separate registrable domain (`deploy/compose/README.md`, "Static site hosting"). Without it only Netlify and Vercel are offered.
- The build runs in the browser on the virtual kernel. Without the kernel the dialog uploads the output folder already in the workspace and does not build.
- A deployment holds at most 2,000 files, 10 MiB per file and 100 MiB in total, and a Project keeps 30 deployments. Hosted deployments count against the Workspace storage quota.
- Sites are static: no server-side code, redirects or custom headers beyond the optional SPA fallback and a `404.html`. Custom domains are not supported.
- Vercel deploys use the token owner's personal scope; team-scoped tokens are not supported. Netlify and Vercel deploys are recorded with their URL, but rollback happens in those services, not in Nuriteo.
- Backups hold the deployment records but not the deployed files, so after a restore hosted sites answer 404 until they are deployed again. The objects of deleted deployments are removed lazily, on the next deployment created or deleted.
