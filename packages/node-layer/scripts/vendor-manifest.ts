export const NODE_RELEASE = {
  version: "v24.17.0",
  tag: "v24.17.0",
  commit: "413e874773eef1e27a8397ddc949dbbe19cadb31",
  tarballUrl: "https://nodejs.org/dist/v24.17.0/node-v24.17.0.tar.gz",
  tarballSha256: "66a10e05fa7875ff1d7d669de405ea6ce8725f2352bd07550f520dea2f880825"
} as const;

/** Paths copied from the tarball; a directory brings every file under it. */
export const VENDORED_FILES = [
  "LICENSE",
  "lib",
  "deps/acorn/acorn/dist/acorn.js",
  "deps/acorn/acorn/LICENSE",
  "deps/acorn/acorn-walk/dist/walk.js",
  "deps/acorn/acorn-walk/LICENSE",
  "deps/minimatch/index.js",
  "deps/minimatch/LICENSE.md",
  // Generator inputs: symbol names, option defaults, versions, and which constants Node exposes.
  "src/env_properties.h",
  "src/async_wrap.h",
  "src/node_exit_code.h",
  "src/node.h",
  "src/node_perf_common.h",
  "src/node_options.h",
  "src/node_options.cc",
  "src/node_constants.cc",
  "src/node_constants.h",
  "src/node_version.h",
  "src/tracing/trace_event_common.h",
  "deps/acorn/acorn/package.json",
  "deps/uv/LICENSE",
  "deps/uv/include/uv.h",
  "deps/uv/include/uv/errno.h",
  "deps/uv/include/uv/unix.h",
  "deps/uv/include/uv/version.h",
  "deps/v8/LICENSE",
  "deps/v8/include/v8-version.h"
] as const;

/** Node's own tests run through the layer as a baseline, and the shims they need. */
export const TEST_SLICE: { readonly support: readonly string[]; readonly tests: readonly string[] } = {
  support: ["test/common"],
  tests: []
};
