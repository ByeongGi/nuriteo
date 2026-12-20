# @nuriteo/module-loader

Module resolution and loading for guest JavaScript in the browser kernel. The browser links ES modules natively; this package decides what each URL serves. Design: `docs/design/virtual-kernel.md`, sections 8.5 and 8.6.

## Parts and where they run

| Part | Runs in | File | Reaches the kernel through |
|---|---|---|---|
| `Resolver` | any thread | `src/resolver/resolver.ts` | an `AsyncFs` or `SyncFs` it is handed |
| `ModuleHost` (kernel-side helper) | its own worker, one per page (`src/helper/helper-worker.ts`) | `src/helper/module-host.ts` | `asyncKernelFs(asyncSys(...))` on a kernel channel of its own |
| `startModuleService` | the page | `src/helper/service.ts` | registers the service worker, starts the helper worker, grants ports |
| service-worker endpoint | the app's service worker | `src/service-worker/endpoint.ts` | a `MessagePort` to the helper |
| `connectServiceWorker` | the page | `src/helper/bridge.ts` | `navigator.serviceWorker` |
| `EsmRuntime` | each guest process worker | `src/runtime/runtime.ts` | `syncKernelFs(syncSys(...))` |
| contract with the CommonJS loader | each guest process worker | `src/runtime/contract.ts` | none |

A guest worker calls `import("/__vfs/<realpath>")`. The service worker forwards the request to the helper, which reads the file, resolves its imports, rewrites it and answers. A stopped service worker restarts on the next request, asks every window client for a new port, and asks again; every load is a pure function of the URL and the filesystem, so a repeated request gets the same bytes.

## URL space

| Path | Serves |
|---|---|
| `/__vfs/<realpath>[?query]` | the file as a module: transformed ESM, a CommonJS facade, a JSON facade or a wasm facade |
| `/__vfs-raw/<realpath>` | the file's bytes, for `WebAssembly.instantiateStreaming` and `import source` |
| `/__node/<name>.js` | a built-in module's facade |
| `/__vk_unresolved/<code>.js?f=<failure>` | a module that fails to link with the failure it carries |
| `/__vk_prelink/m.js?u=<urls>` | imports each listed ES module, ignoring failures (require(esm), below) |
| `/__vk_prelink/linked.js` | calls `__vk_rt.linked()`: the first graph that reaches it is linked |

A process worker is one bundle (`packages/node-layer/scripts/build-worker.ts`) served with a CSP whose `script-src` lists only these paths (with the origin), `data:`, `'unsafe-eval'` and `'wasm-unsafe-eval'`; see `processWorkerCsp` in `test/browser/server.ts`.

Every response has `Cross-Origin-Embedder-Policy: require-corp`, `Cross-Origin-Resource-Policy: same-origin` and `Cache-Control: no-store`. None of these paths reach the network; a missing helper answers 503.

## What the helper rewrites

Line numbers never move. Only static import lines change width.

1. A static `import`/`export ... from` specifier becomes the resolved `/__vfs/` or `/__node/` URL.
2. A specifier that fails to resolve or load becomes a `/__vk_unresolved/` URL. That module imports a name its own URL lacks, so linking fails before any module in the graph runs, as in Node. `translateLinkError` turns the browser's `SyntaxError` back into Node's error.
3. A JSON import's `with { type: "json" }` becomes spaces. The URL serves `export default` of the CommonJS loader's object, so `import` and `require` share one object, as in Node 24. A missing or wrong `type` fails with `ERR_IMPORT_ATTRIBUTE_MISSING` or `ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE`.
4. `import source x from "./m.wasm"` points at `/__vfs-raw/`.
5. `import(` becomes `__vkd_(`, which resolves at call time in the worker, as Node does.
6. `import.meta` becomes `__vk_meta()`: `url`, `filename`, `dirname`, `resolve` and `main`.
7. A leading `#!` becomes `//`.
8. Two lines are appended: hoisted helpers, a prelink import when the file reaches ES modules through literal `require` calls, the linked marker, a self import that registers the namespace for `require(esm)` (with the request's query, so it is the same instance), and `//# sourceURL=file://<realpath>`.
9. A CommonJS file is served as a facade: `default` and `"module.exports"` are `module.exports`, and each name `cjs-module-lexer` finds, following re-exports, is the property's value after the file runs through the shared `require`.
10. A built-in is served as a facade whose names come from `src/builtins/generated.ts`, written by `scripts/generate-builtins.ts` from Node v26.15.1.
11. A `.wasm` file is instantiated as Node 24 instantiates it for `import`: each import module is linked as an ES module and each export is a named export.

A file's format follows Node 24: `.mjs`, `.cjs`, `.json`, `.wasm` by extension; `.js` and extensionless files by the package `type`, then by syntax detection with `es-module-lexer`. Outputs are cached by file identity (device, inode, size, change times) and resolver generation.

## Resolver

`new Resolver(options)` ports Node v26.15.1's ESM and CommonJS resolution, error codes and messages included. Run it with `resolveSync(request, fs)` or `resolveAsync(request, fs)`.

| Option | Default |
|---|---|
| `conditions` | `import`: `node`, `import`, `module-sync`; `require`: `require`, `node`, `module-sync`. Node adds `node-addons` unless `--no-addons`; no native addon can load here, so it is left out. |
| `userConditions` | none (`--conditions`) |
| `substitutions` | the built-in table; `null` turns substitution off |
| `cwd` | `/` |
| `globalPaths` | none (`NODE_PATH`, `~/.node_modules`) |

Results are cached until `invalidate(change)`. A `content` change to a file other than `package.json` changes no resolution and bumps nothing. Any `entries` change (create, unlink, rename, symlink) or a `package.json` write clears the caches and bumps `generation`. The resolver does not watch the filesystem itself, so whoever writes calls `invalidate`. The Studio (`apps/web/src/runtime/kernel/studio-kernel.ts`) calls `Workbench.invalidateModules` for each file it writes to the kernel and when its inotify watch on `node_modules` reports a change.

## Substitution table

`src/substitution/table.ts` holds the entries; `parseSubstitutionTable` validates a table an environment supplies instead.

| Package | Replacement | Version rule |
|---|---|---|
| `lightningcss` | `lightningcss-wasm` | any |
| `esbuild` | `esbuild-wasm` | the original's exact version |
| `rollup` 4 or later | `@rollup/wasm-node` | the original's exact version |
| `@swc/core` | `@swc/wasm` | any |

A bare `import` or `require` of a listed package, from outside that package, resolves to the replacement with the same subpath. Each entry can also carry environment variables (`substitutionEnvironment`) and a `from` node_modules directory.

If the replacement cannot be found, resolution fails with `ERR_VK_SUBSTITUTE_NOT_INSTALLED`. The message names both packages, gives the reason, and ends with the install command, for example `npm install esbuild-wasm@0.27.0`. With `from`, it says the environment did not provide the package there.

`require()` of a `.node` file throws `ERR_DLOPEN_FAILED` from `EsmRuntime.nativeAddonError`. napi-rs loaders catch it and fall through to their wasm path. The message names the package and says whether the table covers it.

The replacement has to be on disk. An environment has three ways to put it there:

- **Project dependency.** The user runs the command from the error, or the project template lists the replacement in `devDependencies`. Nothing else is needed.
- **npm alias.** `"overrides": { "lightningcss": "npm:lightningcss-wasm@^1" }` in the project's `package.json` installs the wasm build under the original name, so no substitution happens. Experiment P6 used this for lightningcss. It also stops esbuild's install script from failing the whole `npm install` on wasm32, which resolution-time substitution cannot do.
- **Preinstalled tree.** The environment ships the replacements in a read-only node_modules and names it in each entry's `from`.

## Contract with the CommonJS loader

`src/runtime/contract.ts` defines both directions. There is one module instance per realpath per worker.

- An `import` of a CommonJS or JSON file calls `CommonJsLoader.requireFile(filename)`, which must use `Module._cache`.
- A `require` of an ES module goes through Node's own `loadESMFromCJS`, which gets the namespace from `EsmLoader.requireNamespace`; Node's `__esModule` interop object comes from `EsmLoader.requireModule`.
- `EsmLoader` returns only a module evaluated before the requiring code ran. For any other module, a `node` process falls back to the Node layer, which evaluates the module itself (`packages/node-layer/src/require-esm.ts`). The helper preloads every ES module a served module reaches through literal `require("...")` calls, directly, through an alias (`__require`, `module.require`) or through the CommonJS files it requires: a prelink module imports them before the importer runs. Side effects therefore run earlier than in Node, and a require that never runs still loads its module.
- `import()` inside CommonJS code calls `EsmLoader.importModule(specifier, parent)`.
- `Module._resolveFilename` calls `EsmLoader.resolve({ mode: "require" })`, so both loaders resolve, and substitute, the same way.

## Where this differs from Node 24

| Behavior | Node 24 | Here | Why |
|---|---|---|---|
| `require()` of an ES module no literal `require` named and nothing imported first | loads it synchronously | in a `node` process, the Node layer parses the module and evaluates it itself (`packages/node-layer/src/require-esm.ts`); a static `import` the browser links later gets a second instance. `EsmRuntime` without that layer throws `ERR_VK_REQUIRE_ESM_NOT_LOADED` | the browser links modules asynchronously; a worker cannot wait for its own module loader |
| `require()` of an ES module during its own evaluation | `ERR_REQUIRE_CYCLE_MODULE` | a module the Node layer is evaluating returns its partly filled namespace; a module the browser is evaluating is evaluated a second time by the Node layer | the Node layer registers a namespace before the body runs; the browser's is registered when its module finishes evaluating |
| `require()` of an ES module with top-level await | `ERR_REQUIRE_ASYNC_MODULE` | the same error when the Node layer evaluates the module; a module already evaluated through `import` returns its namespace | the lexer does not report top-level await, so only the Node layer's parse finds it |
| link error for a missing named export | names the specifier as written (`'./a.js'`) | names the virtual URL (`'/__vfs/…/a.js'`) | the browser reports the rewritten specifier |
| `.ts`, `.mts`, `.cts` | type stripping | `ERR_UNKNOWN_FILE_EXTENSION` | no type stripper in this package |
| typeless `.js` with only top-level `await` as module syntax | detected as ESM | served as CommonJS | `es-module-lexer` does not count top-level `await` |
| `import.source()`, `import.defer()`, `import defer` | supported | passed to the engine unchanged | not needed by the target tools |
| a wasm module's exported mutable global | not checked | its value, read once after instantiation | an ES module binding cannot follow a `WebAssembly.Global`; immutable globals match Node (semantics suite) |

## Tests and measurements

| Command | What it runs |
|---|---|
| `pnpm test:module-loader` | resolver against host Node on a fixture tree, substitutions, transforms, runtime |
| `pnpm test:module-loader-kernel` | the same fixture pairs over the wasm kernel's filesystem (needs `pnpm build:kernel-wasm`) |
| `pnpm test:module-loader-browser` | semantics in real `node` processes in Chrome against host Node, edits, `?t=` versions, service-worker restarts |
| `pnpm test:node-esm-chrome` | ES module scenarios, ESM-only packages and prettier's CLI against host Node; the process worker's CSP |
| `pnpm bench:node-startup` | `node` start-up cold and warm, helper in its worker or on the page; `CODE_CACHE=1` compares CacheStorage-served modules |
| `pnpm test:module-loader-vite` | `vite --version` and `vite build` as `node` processes; each succeeds or stops at a named missing unit. Set `VK_VITE_PROJECT` to a project with `vite` and `@rolldown/binding-wasm32-wasi` installed |
| `pnpm bench:module-loader` | cold and warm link time for Vite and a 1,001-module graph |
| `node packages/module-loader/test/resolver/differential.ts <project>...` | the resolver against host Node on every import harvested from real `node_modules` trees |

`NOTICE.md` lists the vendored lexers and the Node.js code this package ports.
