# Provenance

Pristine files from the Node.js release tarball. Nothing here is edited by hand.
Regenerate with `node packages/node-layer/scripts/vendor-node.ts`; `--check` fails if this tree differs.

- Release: v24.17.0 (v24.17.0)
- Upstream commit: 413e874773eef1e27a8397ddc949dbbe19cadb31
- Tarball: https://nodejs.org/dist/v24.17.0/node-v24.17.0.tar.gz
- Tarball sha256: 66a10e05fa7875ff1d7d669de405ea6ce8725f2352bd07550f520dea2f880825
- Files: 2207, 12161166 bytes
- Patches: none. A change to a vendored file must be a patch under `packages/node-layer/patches/` applied by the script.

Licenses: Node.js is MIT (`LICENSE`, which also carries the notices of the bundled dependencies).
Each vendored dependency keeps its own license file beside it: acorn and acorn-walk (MIT), minimatch (BlueOak-1.0.0), undici (MIT),
libuv headers (MIT), V8 version header (BSD-3-Clause), zlib header (zlib), brotli headers (MIT), zstd headers (BSD-3-Clause),
OpenSSL version file (Apache-2.0), nghttp2 header (MIT, `deps/nghttp2/COPYING`).
The prebuilt `test/wasi/wasm/*.wasm` come from Node's tree, compiled from `test/wasi/c` with wasi-sdk and statically linked
with wasi-libc (Apache-2.0 WITH LLVM-exception, MIT, and CC0-1.0 for parts; see https://github.com/WebAssembly/wasi-libc).
