# Peer terminal comparison

This note records the one terminal capability selected from StackBlitz, GitHub Codespaces, and CodeSandbox. The capability is shell command lists, `;`. Before this change, `shellGrammar.unsupported` included `command lists`. `shellGrammar.commandLists.status` is now `supported`. The OR operator stays supported.

## What the peers document

StackBlitz documents the WebContainers terminal as a normal command workflow. The [IDE screen guide](https://developer.stackblitz.com/guides/user-guide/ide-whats-on-your-screen) says: "The Terminal allows you to run commands, such as `ls`, `mkdir`, `npm start`, `node index.js`, and others – the same way you would on your local machine."

GitHub Codespaces documents a bash session in the browser editor. [Changing the shell in a codespace](https://docs.github.com/en/codespaces/customizing-your-codespace/changing-the-shell-in-a-codespace) says: "Codespaces that use the default dev container image come with the `bash`, `zsh`, and `fish` shells installed. If you open a new codespace in the VS Code web client, or connect to a codespace over SSH, the terminal opens with a `bash` session running by default."

CodeSandbox documents the same local-terminal workflow, including bash. The [repository terminal guide](https://codesandbox.io/docs/learn/repositories/terminal) says: "Terminals run inside CodeSandbox VMs and behave like your local terminals, accepting any commands you are used to running, such as git operations, bash scripts, package-management commands, and start servers." The [Terminals API](https://codesandbox.io/docs/sdk/terminals) creates that shell with the comment "Create a new terminal (bash is default)".

Bash defines the list operators those bash sessions already run. The [Bash reference for lists](https://www.gnu.org/software/bash/manual/html_node/Lists.html) says: "Commands separated by a ';' are executed sequentially; the shell waits for each command to terminate in turn. The return status is the exit status of the last command executed." It also says: "An OR list has the form command1 || command2. command2 is executed if, and only if, command1 returns a non-zero exit status." The return status of an AND or OR list is the exit status of the last command executed in the list. `&&` and `||` have equal precedence and associate to the left. `;` separates those lists.

## What this repository already records

Before this change, `compat/terminal-process-control.json` listed quoted argv, a pipeline, the AND operator, the OR operator, and stdout overwrite in `shellGrammar.supported`. `shellGrammar.unsupported` included background jobs, command substitution, command lists, heredoc, append redirect, stdin redirect, and shell blocks. After this change, `command lists` is in `shellGrammar.supported`, and `shellGrammar.commandLists.status` is `supported`. The other unsupported entries stay unsupported. The diagnostic code remains `ERR_NURITEO_UNSUPPORTED_SHELL_SYNTAX`.

Before this change, `packages/node-runtime/test/process/shell.test.ts` drove `createShellRuntime().run("echo ok; echo injected")` and expected `ShellSyntaxError`. That test now runs `echo one; echo two` and `false; echo after`. It still rejects background jobs, append redirect, stdin redirect, and command substitution. The preview terminal reaches the same parser through `createPreviewShellSession().run()`, which calls `createTerminalSession().run()`. The shipped check is `packages/workspace-runtime/test/terminal-session-control.test.ts`.

The whole terminal contract stays `partial`. Host kernel PTY, background job control, and command substitution stay unsupported. `README.ko.md` and `docs/release/known-limitations.md` still exclude managed cloud, billing, phone-home activation, Docker in the browser, direct TCP databases, native addons, arbitrary native binaries, arbitrary npm packages, and mobile Safari. This comparison does not change those boundaries.

## The capability that shipped

Command lists are on the existing shell step list. A desktop Chrome user can type `;` in the self-hosted editor terminal.

Observable result:

- `echo one; echo two` prints `one`, then `two`, and exits 0.
- `false; echo after` prints `after` and exits 0. The earlier non-zero exit does not skip the next command.
- `echo one; false` exits 2. The list exit code is the exit code of the last command that ran.
- `echo one; echo two | cat` runs `cat` on the command after `;`.
- `echo 'value;not-an-operator'` prints that text. A quoted semicolon stays a literal argument.
- `echo kept || echo skipped` still prints `kept` and exits 0. The second command does not run.
- `false | echo hi || echo recovered` still prints `recovered` and exits 0. A failed pipeline stage skips later `|` stages, and the `||` command still runs.
- `echo kept || echo skipped | cat` still prints `kept` and exits 0. The pipe belongs to the command that did not run, so `cat` does not run.
- `&`, command substitution, `>>`, `<`, and `{` stayed syntax errors at the time; the next section lifts all of them but `{`.

## Line editing, history, jobs, substitution and here-documents

The StackBlitz gap list named Tab completion, command history, background jobs, command substitution, `>>`, `<` and here-documents as missing from the Studio terminal (issues #18 and #19). Both Studio shells now have them.

The Studio picks the shell by the kernel flag. With `NURITEO_VIRTUAL_KERNEL=1`, `StudioKernelTerminal` opens `sh -i` from `packages/process-runtime` on a kernel PTY. That shell already had the POSIX grammar, a raw-mode line editor, Tab completion, ^R and job control with ^Z, `fg` and `bg`. It gains a `history` builtin (`history`, `history N`, `history -c`), completion of package scripts and package-manager subcommands after `npm run`, `pnpm`, `yarn` and `bun`, ^V to type a literal Tab, a ^R whose accepting key also acts (Enter runs the match), here-documents typed at the prompt (the shell asks for body lines with PS2 instead of running the command with an empty body), and a private copy of the terminal descriptor for job control, so `wc -l < file` and a heredoc on a builtin's or a job's stdin no longer end the shell with ENOTTY. History lives in `~/.sh_history`; `/` is persisted in the project's OPFS store, so it survives sessions per project.

Without the kernel, `ProjectTerminalView` runs `createPreviewShellSession()` on the `node-runtime` shell. Its line editor (`apps/web/src/projects/_utils/terminal-line-editor.ts`) follows the kernel editor: cursor keys, ^A ^E ^U ^K ^W, Alt+B/F/D, Up/Down, ^R, Tab completion from `completeCommandLine()` with a listing on the second Tab, typed-ahead lines after Enter, and `> ` continuation lines while `commandLineIncomplete()` says the command is open. History is kept per project in localStorage and passed to the shell's `history` builtin. The shell's grammar (`packages/node-runtime/src/shell/command-line.ts`) adds:

- `cmd &`, `jobs`, `fg`, `bg`, `kill %n`, `wait`, and `$!`. A job's output keeps streaming to its terminal after the prompt returns, and `[n]+  Done  cmd` reports its end. A job is a promise here, not a process, so ^Z cannot stop it.
- `$(...)`, backquotes, `$NAME`, `${NAME}`, `$?`, `~` and `NAME=value`.
- `>>`, `<`, `2>`, `2>&1`, `>&2`, `&>`, `<<<`, and here-documents with `<<`, `<<-` and quoted delimiters.

Package scripts keep the narrower `parseShell` grammar. `{ ...; }`, `( ... )`, control flow, `$((...))`, `${NAME:-...}` and globs still fail with `ERR_NURITEO_UNSUPPORTED_SHELL_SYNTAX` in the shell without the kernel. The evidence is `packages/node-runtime/test/process/shell.test.ts`, `packages/workspace-runtime/test/terminal-session-control.test.ts`, `apps/web/test/studio/terminal-line-editor.test.ts` and `packages/process-runtime/test/interactive.test.ts`.
