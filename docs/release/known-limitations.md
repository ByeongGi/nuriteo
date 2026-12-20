# Known limitations

NURITEO Core is the self-hosted edition. Managed cloud, billing, license keys, and phone-home activation are out of scope.

The supported path is desktop Chrome: open a Vite or Next.js project, install its declared packages with npm, edit, and preview. The Studio runs projects on the virtual kernel (Node in the browser) by default in local development (`pnpm dev`, `pnpm dev:stack`). A Compose or Helm deployment turns it on with `compose.virtual-kernel.yaml` or `virtualKernel.enabled`, once a separate runtime domain has wildcard DNS and TLS (`deploy/compose/README.md`, "Virtual kernel runtime origin"). Without the kernel the Studio runs the shipped runtime.

Virtual kernel and runtime choice:

- A new project's packages depend on the runtime it was created on. On the kernel the product templates install Vite 8 and Next.js 16 with npm; on the shipped runtime they keep Vite 6, Next.js 15.5.26 and a pnpm lockfile the shipped runtime reads. A project saved on one runtime and opened on the other keeps its own `package.json`, so it may not install there: change the versions in `package.json` (for the kernel, as in `getProjectTemplate(id, "kernel")`) and delete the old lockfile.
- The kernel has npm, not pnpm or Yarn.
- Packages with native binaries run only where a wasm build exists and npm or the kernel's substitution table selects it (`docs/design/virtual-kernel.md`, 8.6).

These are outside the supported path:

- arbitrary npm packages
- mobile Safari
- Docker in the browser
- direct TCP databases
- native addons
- arbitrary native binaries

The Studio terminal runs one of two shells. With the virtual kernel on (`NURITEO_VIRTUAL_KERNEL=1`) it is a POSIX `sh` on a kernel PTY with the whole sh grammar and job control, including ^Z. Without the kernel it is a smaller shell: it runs pipelines, `&&`, `||`, `;`, `cmd &` jobs with `jobs`, `fg`, `bg`, `kill %n` and `wait`, `$(...)` and backquotes, `$NAME`, the redirections `>`, `>>`, `<`, `2>&1`, `&>`, and here-documents. It does not run `{ ...; }` blocks, `( ... )` subshells, `if`/`for`/`while`, `$((...))`, `${NAME:-...}` operators or globs, and reports them with `ERR_NURITEO_UNSUPPORTED_SHELL_SYNTAX`. Its jobs cannot be stopped: ^Z does nothing there, and `bg` only reports that the job already runs. Both shells complete with Tab and keep a per-project command history across sessions.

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
