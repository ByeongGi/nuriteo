# @nuriteo/embed-sdk

Embed Nuriteo projects in a page and drive them from JavaScript, in the manner of `@stackblitz/sdk`.
Nuriteo is self-hosted, so every call names the instance with `origin`.

```js
import { embedProject } from "@nuriteo/embed-sdk";

const vm = await embedProject("demo", { example: "<published example id>" }, {
  origin: "https://nuriteo.example.com",
  openFile: ["src/App.tsx", "README.md"],
  view: "both",
  height: 520
});

await vm.applyFsDiff({ create: { "src/App.tsx": "export default () => 'hi';\n" }, destroy: ["README.md"] });
console.log(await vm.getFsSnapshot());
await vm.editor.openFile("src/App.tsx");
console.log(await vm.preview.getUrl());
await vm.setView("preview");
```

`examples/basic.html` is a complete page.

## Sources

| Source | Shows | Embed path |
| --- | --- | --- |
| `{ example: id }`, `{ example: id, version: n }` | A published example (latest or a fixed version). Edits stay in the frame. | `/embed/examples/<id>[/versions/<n>]` |
| `{ share: token }` | A read-only share link. Edits stay in the frame. The token is a credential: whoever sees the page can read the project. | `/embed/share/<token>` |
| `{ workspaceId, projectId }` | A project the viewer can read, signed in. Saving works as in the Studio. | `/embed/workspaces/<w>/projects/<p>` |

`embedGithubProject(element, "owner/repo", options)` embeds a card that opens the repository as a new project in a new tab (creating a project needs the viewer's session and workspace choice); its VM reports no capabilities.

## API

- `embedProject(elementOrId, source, options): Promise<NuriteoVM>` replaces the element with an iframe and resolves once the Studio answers.
- `embedGithubProject(elementOrId, repository, options): Promise<NuriteoVM>`
- `openProject(source, options)`, `openGithubProject(repository, options)` open the full Studio (or example, share page, GitHub import) in a new tab.
- `connect(iframe, { origin })` attaches to an iframe already in the page (for example one pasted from the embed dialog).
- `embedUrl`, `projectUrl`, `githubUrl` build the URLs without touching the DOM.

Options (all optional except `origin`):

| Option | URL parameter | Meaning |
| --- | --- | --- |
| `openFile: string \| string[]` | `file=a,b` | Open these files as tabs; show the first. |
| `view: "editor" \| "preview" \| "both"` | `view=` | What is visible. Default both. |
| `terminal: boolean` | `terminal=1\|0` (`hideTerminal`) | Show or keep closed the terminal panel. |
| `hideExplorer: boolean` | `hideExplorer=1` | Hide the file explorer. |
| `theme: "light" \| "dark"` | `theme=` | Force a theme; default is the viewer's system setting. |
| `clickToLoad: boolean` | `ctl=1` | Show a button; boot the project only after a click. |
| `initialPath: string` | `initialpath=/about` | The preview's first path. |
| `height`, `width`, `title` | | iframe size (number = px) and accessible name. |
| `connectTimeoutMs`, `requestTimeoutMs` | | Defaults 20 s and 30 s. |

The same URL parameters work on the Studio route (`/workspaces/<w>/projects/<p>/studio?file=...`).

`NuriteoVM`:

- `capabilities: readonly string[]`, `writable: boolean` (from the handshake)
- `getFsSnapshot(): Promise<Record<path, text>>` (text files only)
- `applyFsDiff({ create?: Record<path, text>, destroy?: path[] })`
- `editor.openFile(path | path[])`
- `preview.getUrl(): Promise<string | null>`
- `setView("editor" | "preview" | "both")`
- `destroy()` stops listening; the iframe stays.

Failures reject with `EmbedProtocolError` whose `code` is one of `BAD_REQUEST`, `NOT_FOUND`, `NOT_READY` (still loading, or click-to-load not clicked yet), `READ_ONLY`, `TIMEOUT`, `UNSUPPORTED_METHOD`, `UNSUPPORTED_VERSION`, `FAILED`.

## Requirements of the embedding page

- **Cross-origin isolation.** Projects run in the browser and need `SharedArrayBuffer`, which a frame gets only when the top page sends `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` (or `credentialless`). `embedProject` sets `allow="cross-origin-isolated"` on the iframe; `/embed/` pages answer `Cross-Origin-Resource-Policy: cross-origin`. Without isolation the embed explains this and offers "NURITEO에서 열기"; the VM still connects with no capabilities.
- **Allowed origin.** The instance's `NURITEO_EMBED_ALLOWED_ORIGINS` decides who may frame `/embed/` pages (CSP `frame-ancestors`) and who may drive them over postMessage. Default: any site for examples, share links and GitHub cards; only the instance itself for signed-in projects.
- **Signed-in projects across sites.** The session cookie is `SameSite=Lax`, so a project embed on another site (different registrable domain) is not signed in and asks the viewer to open Nuriteo instead.

## postMessage protocol (version 1)

Every message is `{ channel: "nuriteo-embed", version: 1, kind, ... }`.

- SDK → Studio: `{ kind: "request", id, method, params }` with `method` one of `handshake` (`{ versions: number[] }`), `getFsSnapshot`, `applyFsDiff` (`{ create, destroy }`), `editor.openFile` (`{ path }`), `preview.getUrl`, `setView` (`{ view }`).
- Studio → SDK: `{ kind: "response", id, ok: true, result }` or `{ kind: "response", id, ok: false, error: { code, message } }`; and `{ kind: "event", event: "ready" }` once loaded.
- The handshake answers `{ protocolVersion, capabilities, writable }`. The SDK retries it until the frame loads; a `ready` event short-circuits the wait.

Origin checks:

- The SDK posts only to its iframe's window with the configured instance origin as `targetOrigin`, and accepts only messages whose `source` is that window and whose `origin` is that instance.
- The Studio answers only its parent window, only when the sender's origin passes the instance's allowlist (plus its own origin), never with `targetOrigin: "*"`; requests from other windows, opaque origins, or malformed messages get no reply. The `ready` event goes only to `location.ancestorOrigins[0]` when the browser reports it and it is allowed.
- Paths are project-relative (`..`, empty segments, backslashes and control characters are refused); one diff holds at most 1,000 files and about 16 MiB.

An incompatible change bumps `version`; a Studio refuses a handshake that does not list its version.

## Tests

`pnpm test:embed-sdk` (protocol, URL options, SDK ↔ host channel) and, after a production build, `pnpm --filter @nuriteo/web test:browser-embed-sdk` (a cross-site page embeds an example in Chromium and drives it).
