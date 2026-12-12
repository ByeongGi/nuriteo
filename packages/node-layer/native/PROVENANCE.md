# node-native.wasm

Built by `node packages/node-layer/scripts/build-native.ts`; `--check` rebuilds it and fails if the bytes differ.

- sha256: 5c1ab47e32f6a4152c52936f11695a93676698a314185d43b270b53aa082edec
- Size: 3516464 bytes
- Toolchain: Zig 0.16.0 (`zig build-exe -target wasm32-wasi -O ReleaseFast -fstrip`, wasi-libc as Zig bundles it)
- C sources: 76 files from https://nodejs.org/dist/v24.17.0/node-v24.17.0.tar.gz (sha256 66a10e05fa7875ff1d7d669de405ea6ce8725f2352bd07550f520dea2f880825), unmodified:
  deps/zlib (Chromium's zlib 1.3.1 fork, the CPU_NO_SIMD file set of zlib.gyp), deps/brotli (the brotli_sources of brotli.gyp),
  deps/zstd (the zstd_sources of zstd.gyp), deps/llhttp (llhttp 9.4.2, the llhttp_sources of llhttp.gyp),
  compiled with -DCPU_NO_SIMD -DHAVE_HIDDEN -DXXH_NAMESPACE=ZSTD_ -DZSTD_DISABLE_ASM.
- OpenSSL 3.5.7: 1003 libcrypto files from the same tarball's deps/openssl, unmodified, as the
  deps/openssl/config/archs/linux-elf/no-asm openssl.gypi lists them without libssl (two record-padding files of libssl stay, which
  the default provider calls) and without the thread pool, compiled with -DNDEBUG -DOPENSSL_USE_NODELETE -DL_ENDIAN -DOPENSSL_BUILDING_OPENSSL -DOPENSSL_PIC -DOPENSSL_NO_ASM -DOPENSSL_NO_HW -DOPENSSL_API_COMPAT=0x10100001L -DSTATIC_LEGACY -DOPENSSLDIR="/etc/ssl" -DENGINESDIR="/dev/null" -DMODULESDIR="/dev/null" -DOPENSSL_AES_CONST_TIME.
  Its configuration.h is that directory's without OPENSSL_THREADS and with OPENSSL_NO_SECURE_MEMORY, OPENSSL_NO_SOCK, OPENSSL_NO_DGRAM, OPENSSL_NO_UI_CONSOLE, OPENSSL_NO_THREAD_POOL, OPENSSL_NO_DEFAULT_THREAD_POOL defined,
  and its dso_conf.h selects DSO_NONE;
  both are written by the build. deps/ncrypto/ncrypto.cc (Node's OpenSSL wrapper) is compiled unmodified as C++20.
- Glue: `compression.c` (the compression contexts of Node's src/node_zlib.cc in C), `http_parser.c` (the parser state of
  src/node_http_parser.cc in C), `crypto.zig` (hashes from the Zig standard library), and `openssl.cc` (the parts of
  Node's src/crypto/*.cc below V8, over ncrypto and OpenSSL).
- Build paths are mapped to `.` (`-ffile-prefix-map`), so OpenSSL's error records name files relative to the tarball.

Licenses: zlib (zlib license), brotli (MIT), zstd (BSD-3-Clause), llhttp (MIT, deps/llhttp/LICENSE-MIT), OpenSSL
(Apache-2.0, deps/openssl/openssl/LICENSE.txt), Node.js and ncrypto (MIT), the Zig standard library, libc++, and wasi-libc
(MIT; libc++ is Apache-2.0 WITH LLVM-exception).
Their texts ship beside the vendored headers in `third_party/node` and in `third_party/node/LICENSE`; Zig's is at https://github.com/ziglang/zig/blob/master/LICENSE.
