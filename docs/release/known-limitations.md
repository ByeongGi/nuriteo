# Known limitations

NURITEO Core is the self-hosted edition. Managed cloud, billing, license keys, and phone-home activation are out of scope.

The supported path is desktop Chrome: open a Vite project, install its declared packages, edit, and preview. These are outside that path:

- arbitrary npm packages
- mobile Safari
- Docker in the browser
- direct TCP databases
- native addons
- arbitrary native binaries

The Studio terminal runs one of two shells. With the virtual kernel on (`NURITEO_VIRTUAL_KERNEL=1`) it is a POSIX `sh` on a kernel PTY with the whole sh grammar and job control, including ^Z. Without the kernel it is a smaller shell: it runs pipelines, `&&`, `||`, `;`, `cmd &` jobs with `jobs`, `fg`, `bg`, `kill %n` and `wait`, `$(...)` and backquotes, `$NAME`, the redirections `>`, `>>`, `<`, `2>&1`, `&>`, and here-documents. It does not run `{ ...; }` blocks, `( ... )` subshells, `if`/`for`/`while`, `$((...))`, `${NAME:-...}` operators or globs, and reports them with `ERR_NURITEO_UNSUPPORTED_SHELL_SYNTAX`. Its jobs cannot be stopped: ^Z does nothing there, and `bg` only reports that the job already runs. Both shells complete with Tab and keep a per-project command history across sessions.

Rollback of a published SDK asset set switches the channel pointer. It does not rewrite an installed database. Database changes move forward only.

Files brought in from a computer, as a zip for a new Project or dropped on the Studio file tree, must fit what Studio can open again: 256 files, 1 MiB per file, 8 MiB in total. `node_modules` and `.git` are not imported, and symbolic links, encrypted zips, and ZIP64 archives are refused. A Project zip download holds the files the browser workspace holds, within the same limits.

Opening a repository URL (`/github/<owner>/<repo>[/tree/<ref>/<path>]`, `/gitlab/<group...>/<repo>[/-/tree/<ref>/<path>]`) creates a new Project from one branch or tag. Core fetches it server-side at depth 1, anonymously unless the user linked a credential for a registered provider. Limits:

- At most 2,500 files, 256 MB in total and 16 MB per file; larger trees are refused (open a subdirectory instead). The fetch itself is bounded to 512 MB and the Git operation timeout (30 s by default).
- Commit SHAs are not accepted as refs, and file (`/blob/`) URLs are not opened.
- Symlinks and submodules are left out of the Project.
- The Project is bound to the remote for pull and push only when it holds a whole branch of an administrator-registered provider. Tags, subdirectories, trees with left-out entries, and the built-in public github.com/gitlab.com origin open as unlinked copies.
- `/gitlab/` uses the first active GitLab provider an administrator registered, or gitlab.com when there is none. A registered but disabled github.com or gitlab.com provider blocks the built-in fallback.
