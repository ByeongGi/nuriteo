# node-native.wasm

Built by `node packages/node-layer/scripts/build-native.ts`; `--check` rebuilds it and fails if the bytes differ.

- sha256: 84887ed56510f7d52c7be35776f36b626b6b9264c722dc244cc2577da381dc0b
- Size: 4564624 bytes
- Toolchain: Zig 0.16.0 (`zig build-exe -target wasm32-wasi -O ReleaseFast -fstrip`, wasi-libc as Zig bundles it)
- C sources: 76 files from https://nodejs.org/dist/v26.15.1/node-v26.15.1.tar.gz (sha256 3808a6e303b9b02b02e559560489b21ea4e893defa0fbe2e99340ca551b928aa), unmodified:
  deps/zlib (Chromium's zlib 1.4 fork, the CPU_NO_SIMD file set of zlib.gyp), deps/brotli (the brotli_sources of brotli.gyp),
  deps/zstd (the zstd_sources of zstd.gyp), deps/llhttp (llhttp 9.5.0, the llhttp_sources of llhttp.gyp),
  compiled with -DCPU_NO_SIMD -DHAVE_HIDDEN -DXXH_NAMESPACE=ZSTD_ -DZSTD_DISABLE_ASM.
- nghttp2 1.71.0: the 26 nghttp2_sources of deps/nghttp2/nghttp2.gyp from the same tarball, unmodified, with its
  lib/includes/config.h, compiled with -D_U_= -DBUILDING_NGHTTP2 -DNGHTTP2_STATICLIB -DHAVE_CONFIG_H.
- OpenSSL 3.5.10: 1060 libssl and libcrypto files from the same tarball's deps/openssl, unmodified, as the
  deps/openssl/config/archs/linux-elf/no-asm openssl.gypi lists them without the thread pool and QUIC, compiled with
  -DNDEBUG -DOPENSSL_USE_NODELETE -DL_ENDIAN -DOPENSSL_BUILDING_OPENSSL -DBROTLI -DZLIB -DZSTD -DOPENSSL_PIC -DOPENSSL_NO_ASM -DOPENSSL_NO_HW -DOPENSSL_API_COMPAT=0x10100001L -DSTATIC_LEGACY -DOPENSSLDIR="/etc/ssl" -DENGINESDIR="/dev/null" -DMODULESDIR="/dev/null" -DOPENSSL_AES_CONST_TIME.
  Its configuration.h is that directory's without OPENSSL_THREADS and with OPENSSL_NO_SECURE_MEMORY, OPENSSL_NO_SOCK, OPENSSL_NO_DGRAM, OPENSSL_NO_TFO, OPENSSL_NO_DTLS, OPENSSL_NO_DTLS1, OPENSSL_NO_DTLS1_2, OPENSSL_NO_QUIC, OPENSSL_NO_QLOG, OPENSSL_NO_SCTP, OPENSSL_NO_UI_CONSOLE, OPENSSL_NO_THREAD_POOL, OPENSSL_NO_DEFAULT_THREAD_POOL defined,
  and its dso_conf.h selects DSO_NONE;
  both are written by the build. Its crypto/comp builds over the zlib, brotli, and zstd above, as openssl.gyp links them.
  deps/ncrypto/ncrypto.cc (Node's OpenSSL wrapper) and engine.cc are compiled unmodified as C++20 with ncrypto.gyp's OpenSSL 3
  defines: -DNCRYPTO_BSSL_LIBDECREPIT_MISSING=1 -DOPENSSL_API_COMPAT=(OPENSSL_CONFIGURED_API<30000?OPENSSL_CONFIGURED_API:30000) -DOPENSSL_NO_DEPRECATED, and for engine.cc
  -DNCRYPTO_BSSL_LIBDECREPIT_MISSING=1 -DOPENSSL_API_COMPAT=(OPENSSL_CONFIGURED_API<30000?OPENSSL_CONFIGURED_API:30000) -DOPENSSL_SUPPRESS_DEPRECATED -DNCRYPTO_ENGINE_COMPAT=1.
  src/node_root_certs.h (Node's bundled root store, Mozilla's list) is compiled in from the same tarball, unmodified.
- Glue: `compression.c` (the compression contexts of Node's src/node_zlib.cc in C), `http_parser.c` (the parser state of
  src/node_http_parser.cc in C), `http2.c` (the nghttp2 callbacks and submissions of src/node_http2.cc in C),
  `crypto.zig` (hashes from the Zig standard library), and `openssl.cc`, `x509.cc`, `tls.cc`, `pqc.cc`, `digest.cc`
  (the parts of Node's src/crypto/*.cc below V8, over ncrypto and OpenSSL; `glue.h` is what they share).
- Build paths are mapped (`-ffile-prefix-map`): OpenSSL's sources to `..`, so its error records name `../deps/openssl/...` as
  Node's own build (from out/) does; everything else to `.`. The artifact holds no host path.

Licenses: zlib (zlib license), brotli (MIT), zstd (BSD-3-Clause), llhttp (MIT, deps/llhttp/LICENSE-MIT), nghttp2 (MIT,
deps/nghttp2/COPYING), OpenSSL (Apache-2.0, deps/openssl/openssl/LICENSE.txt), Node.js and ncrypto (MIT), the Zig standard
library, libc++, and wasi-libc (MIT; libc++ is Apache-2.0 WITH LLVM-exception).
Their texts ship beside the vendored headers in `third_party/node` and in `third_party/node/LICENSE`; Zig's is at https://github.com/ziglang/zig/blob/master/LICENSE.
