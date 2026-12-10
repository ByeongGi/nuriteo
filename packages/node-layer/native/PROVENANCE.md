# node-native.wasm

Built by `node packages/node-layer/scripts/build-native.ts`; `--check` rebuilds it and fails if the bytes differ.

- sha256: 37a9cea3c344b7520988d709b6d8adc058c3c237fc7374d80fda657220e0b328
- Size: 1322614 bytes
- Toolchain: Zig 0.16.0 (`zig build-exe -target wasm32-wasi -O ReleaseFast -fstrip`, wasi-libc as Zig bundles it)
- C sources: 73 files from https://nodejs.org/dist/v24.17.0/node-v24.17.0.tar.gz (sha256 66a10e05fa7875ff1d7d669de405ea6ce8725f2352bd07550f520dea2f880825), unmodified:
  deps/zlib (Chromium's zlib 1.3.1 fork, the CPU_NO_SIMD file set of zlib.gyp), deps/brotli (the brotli_sources of brotli.gyp),
  deps/zstd (the zstd_sources of zstd.gyp), compiled with -DCPU_NO_SIMD -DHAVE_HIDDEN -DXXH_NAMESPACE=ZSTD_ -DZSTD_DISABLE_ASM.
- Glue: `compression.c` (the compression contexts of Node's src/node_zlib.cc in C) and `crypto.zig` (hashes from the Zig standard library).

Licenses: zlib (zlib license), brotli (MIT), zstd (BSD-3-Clause), Node.js (MIT), the Zig standard library and wasi-libc (MIT).
Their texts ship beside the vendored headers in `third_party/node` and in `third_party/node/LICENSE`; Zig's is at https://github.com/ziglang/zig/blob/master/LICENSE.
