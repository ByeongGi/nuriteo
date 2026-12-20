// The compression contexts of Node v26.15.1's src/node_zlib.cc (ZlibContext, BrotliEncoderContext,
// BrotliDecoderContext, ZstdCompressContext, ZstdDecompressContext) and its crc32c in C, over the
// same zlib, brotli, and zstd sources Node bundles. The JS-facing stream (write scheduling, callbacks, buffer
// bounds) is in src/bindings/zlib.ts.
//
// Copyright Joyent, Inc. and other Node contributors. MIT license; see third_party/node/LICENSE.

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "brotli/decode.h"
#include "brotli/encode.h"
#include "brotli/shared_dictionary.h"
#include "zlib.h"
#include "zstd.h"
#include "zstd_errors.h"

#define EXPORT(name) __attribute__((export_name(name)))

enum node_zlib_mode {
  NONE,
  DEFLATE,
  INFLATE,
  GZIP,
  GUNZIP,
  DEFLATERAW,
  INFLATERAW,
  UNZIP,
  BROTLI_DECODE,
  BROTLI_ENCODE,
  ZSTD_COMPRESS,
  ZSTD_DECOMPRESS
};

#define GZIP_HEADER_ID1 0x1f
#define GZIP_HEADER_ID2 0x8b

typedef struct {
  const char* message;
  const char* code;
  int32_t err;
} compression_error;

static const compression_error NO_ERROR = {0, 0, 0};

static compression_error make_error(const char* message, const char* code, int err) {
  compression_error e = {message, code, err};
  return e;
}

typedef struct {
  z_stream strm;
  int level, window_bits, mem_level, strategy, flush, err;
  unsigned gzip_id_bytes_read;
  int zlib_init_done;
  int auto_detect;
  int reject_garbage_after_end;
  // A gzip or zlib-wrapped deflate member is complete once deflate() has returned Z_STREAM_END;
  // output_emitted is whether the current one has written any bytes (ZlibContext's flags).
  int stream_complete;
  int output_emitted;
  unsigned char* dictionary;
  uint32_t dictionary_len;
} zlib_ctx;

/** The last successful brotli parameters (RecordBrotliParam), replayed by a reset. */
typedef struct {
  int key;
  uint32_t value;
} brotli_param;

typedef struct {
  const uint8_t* next_in;
  uint8_t* next_out;
  size_t avail_in, avail_out;
  int flush;
  BrotliEncoderState* enc;
  BrotliEncoderPreparedDictionary* prepared;
  BrotliDecoderState* dec;
  BROTLI_BOOL last_enc_result;
  BrotliDecoderResult last_dec_result;
  BrotliDecoderErrorCode error;
  char error_string[64];
  uint8_t* dictionary;
  uint32_t dictionary_len;
  brotli_param* params;
  uint32_t params_len;
} brotli_ctx;

typedef struct {
  ZSTD_inBuffer input;
  ZSTD_outBuffer output;
  int flush;
  ZSTD_CCtx* cctx;
  ZSTD_DCtx* dctx;
  unsigned long long pledged_src_size;
  ZSTD_ErrorCode error;
  const char* error_code_string;
  const char* error_string;
  /* ZstdCompressContext: the bytes consumed against the pledge (has_consumed_src_size false when it
   * is unknown), and whether the current frame has ended, is complete, and has written output. */
  int has_consumed_src_size;
  unsigned long long consumed_src_size;
  int frame_ended;
  int frame_complete;
  int frame_output_emitted;
  /* ZstdDecompressContext: where it is between frames. */
  int decoding_frame_after_complete;
  int reject_garbage_after_end;
  int ignoring_trailing_input;
  size_t frame_prefix_size;
  uint8_t possible_frame_types;
} zstd_ctx;

typedef struct {
  enum node_zlib_mode mode;
  enum node_zlib_mode kind;
  union {
    zlib_ctx z;
    brotli_ctx b;
    zstd_ctx s;
  } u;
} ctx;

static void* copy_bytes(const void* data, uint32_t len) {
  if (len == 0) return 0;
  void* out = malloc(len);
  memcpy(out, data, len);
  return out;
}

static const char* zlib_strerror(int err) {
  switch (err) {
    case Z_OK: return "Z_OK";
    case Z_STREAM_END: return "Z_STREAM_END";
    case Z_NEED_DICT: return "Z_NEED_DICT";
    case Z_ERRNO: return "Z_ERRNO";
    case Z_STREAM_ERROR: return "Z_STREAM_ERROR";
    case Z_DATA_ERROR: return "Z_DATA_ERROR";
    case Z_MEM_ERROR: return "Z_MEM_ERROR";
    case Z_BUF_ERROR: return "Z_BUF_ERROR";
    case Z_VERSION_ERROR: return "Z_VERSION_ERROR";
  }
  return "Z_UNKNOWN_ERROR";
}

static const char* zstd_strerror(ZSTD_ErrorCode err) {
#define V(code) \
  if (err == code) return #code;
  V(ZSTD_error_no_error)
  V(ZSTD_error_GENERIC)
  V(ZSTD_error_prefix_unknown)
  V(ZSTD_error_version_unsupported)
  V(ZSTD_error_frameParameter_unsupported)
  V(ZSTD_error_frameParameter_windowTooLarge)
  V(ZSTD_error_corruption_detected)
  V(ZSTD_error_checksum_wrong)
  V(ZSTD_error_literals_headerWrong)
  V(ZSTD_error_dictionary_corrupted)
  V(ZSTD_error_dictionary_wrong)
  V(ZSTD_error_dictionaryCreation_failed)
  V(ZSTD_error_parameter_unsupported)
  V(ZSTD_error_parameter_combination_unsupported)
  V(ZSTD_error_parameter_outOfBound)
  V(ZSTD_error_tableLog_tooLarge)
  V(ZSTD_error_maxSymbolValue_tooLarge)
  V(ZSTD_error_maxSymbolValue_tooSmall)
  V(ZSTD_error_stabilityCondition_notRespected)
  V(ZSTD_error_stage_wrong)
  V(ZSTD_error_init_missing)
  V(ZSTD_error_memory_allocation)
  V(ZSTD_error_workSpace_tooSmall)
  V(ZSTD_error_dstSize_tooSmall)
  V(ZSTD_error_srcSize_wrong)
  V(ZSTD_error_dstBuffer_null)
  V(ZSTD_error_noForwardProgress_destFull)
  V(ZSTD_error_noForwardProgress_inputEmpty)
#undef V
  return "ZSTD_error_GENERIC";
}

/* ZlibContext */

static compression_error zlib_error_for_message(const zlib_ctx* z, const char* message) {
  if (z->strm.msg != 0) message = z->strm.msg;
  return make_error(message, zlib_strerror(z->err), z->err);
}

static compression_error zlib_set_dictionary(ctx* c) {
  zlib_ctx* z = &c->u.z;
  if (z->dictionary_len == 0) return NO_ERROR;
  z->err = Z_OK;
  switch (c->mode) {
    case DEFLATE:
    case DEFLATERAW:
      z->err = deflateSetDictionary(&z->strm, z->dictionary, z->dictionary_len);
      break;
    case INFLATERAW:
      z->err = inflateSetDictionary(&z->strm, z->dictionary, z->dictionary_len);
      break;
    default:
      break;
  }
  if (z->err != Z_OK) return zlib_error_for_message(z, "Failed to set dictionary");
  return NO_ERROR;
}

static void zlib_clear_dictionary(zlib_ctx* z) {
  free(z->dictionary);
  z->dictionary = 0;
  z->dictionary_len = 0;
}

/** Returns 1 on the first call, which initializes zlib; err holds the result. */
static int zlib_init_zlib(ctx* c) {
  zlib_ctx* z = &c->u.z;
  if (z->zlib_init_done) return 0;
  // If deflateInit2() fails with Z_VERSION_ERROR, msg remains uninitialized.
  z->strm.msg = 0;
  switch (c->mode) {
    case DEFLATE:
    case GZIP:
    case DEFLATERAW:
      z->err = deflateInit2(&z->strm, z->level, Z_DEFLATED, z->window_bits, z->mem_level, z->strategy);
      break;
    case INFLATE:
    case GUNZIP:
    case INFLATERAW:
    case UNZIP:
      z->err = inflateInit2(&z->strm, z->window_bits);
      break;
    default:
      abort();
  }
  if (z->err != Z_OK) {
    zlib_clear_dictionary(z);
    c->mode = NONE;
    return 1;
  }
  zlib_set_dictionary(c);
  z->zlib_init_done = 1;
  return 1;
}

/** ResetZStream. */
static compression_error zlib_reset_zstream(ctx* c) {
  zlib_ctx* z = &c->u.z;
  if (zlib_init_zlib(c) && z->err != Z_OK) return zlib_error_for_message(z, "Failed to init stream before reset");
  z->err = Z_OK;
  switch (c->mode) {
    case DEFLATE:
    case DEFLATERAW:
    case GZIP:
      z->err = deflateReset(&z->strm);
      break;
    case INFLATE:
    case INFLATERAW:
    case GUNZIP:
    case UNZIP:
      z->err = inflateReset(&z->strm);
      break;
    default:
      break;
  }
  if (z->err != Z_OK) return zlib_error_for_message(z, "Failed to reset stream");
  z->stream_complete = 1;
  z->output_emitted = 0;
  return zlib_set_dictionary(c);
}

/** ResetStream: refused once an incomplete gzip member has written its header; unzip detects again. */
static compression_error zlib_reset_stream(ctx* c) {
  zlib_ctx* z = &c->u.z;
  if (c->mode == GZIP && !z->stream_complete && z->output_emitted) {
    return make_error("Cannot reset a gzip stream with an incomplete member; end the stream or start a new gzip compressor",
                      "ERR_ZLIB_INCOMPLETE_FRAME", Z_STREAM_ERROR);
  }
  if (z->auto_detect) {
    c->mode = UNZIP;
    z->gzip_id_bytes_read = 0;
  }
  return zlib_reset_zstream(c);
}

static void zlib_work(ctx* c) {
  zlib_ctx* z = &c->u.z;
  if (zlib_init_zlib(c) && z->err != Z_OK) return;
  const Bytef* next_expected_header_byte = 0;
  switch (c->mode) {
    case DEFLATE:
    case GZIP:
    case DEFLATERAW: {
      const unsigned out_before = z->strm.avail_out;
      z->err = deflate(&z->strm, z->flush);
      if (out_before > z->strm.avail_out) z->output_emitted = 1;
      if (z->err == Z_STREAM_END) {
        z->stream_complete = 1;
        z->output_emitted = 0;
      } else if (z->err == Z_OK || z->err == Z_BUF_ERROR) {
        z->stream_complete = 0;
      }
      break;
    }
    case UNZIP:
      if (z->strm.avail_in > 0) next_expected_header_byte = z->strm.next_in;
      switch (z->gzip_id_bytes_read) {
        case 0:
          if (next_expected_header_byte == 0) break;
          if (*next_expected_header_byte == GZIP_HEADER_ID1) {
            z->gzip_id_bytes_read = 1;
            next_expected_header_byte++;
            if (z->strm.avail_in == 1) break;
          } else {
            c->mode = INFLATE;
            break;
          }
          // fallthrough
        case 1:
          if (next_expected_header_byte == 0) break;
          if (*next_expected_header_byte == GZIP_HEADER_ID2) {
            z->gzip_id_bytes_read = 2;
            c->mode = GUNZIP;
          } else {
            c->mode = INFLATE;
          }
          break;
        default:
          abort();
      }
      // fallthrough
    case INFLATE:
    case GUNZIP:
    case INFLATERAW:
      z->err = inflate(&z->strm, z->flush);
      if (c->mode != INFLATERAW && z->err == Z_NEED_DICT && z->dictionary_len != 0) {
        z->err = inflateSetDictionary(&z->strm, z->dictionary, z->dictionary_len);
        if (z->err == Z_OK) {
          z->err = inflate(&z->strm, z->flush);
        } else if (z->err == Z_DATA_ERROR) {
          z->err = Z_NEED_DICT;
        }
      }
      while (z->strm.avail_in > 0 && c->mode == GUNZIP && z->err == Z_STREAM_END && !z->reject_garbage_after_end &&
             z->strm.next_in[0] != 0x00) {
        zlib_reset_zstream(c);
        z->err = inflate(&z->strm, z->flush);
      }
      break;
    default:
      abort();
  }
}

static compression_error zlib_error_info(const ctx* c) {
  const zlib_ctx* z = &c->u.z;
  switch (z->err) {
    case Z_OK:
    case Z_BUF_ERROR:
      if (z->strm.avail_out != 0 && z->flush == Z_FINISH) return zlib_error_for_message(z, "unexpected end of file");
      // fallthrough
    case Z_STREAM_END:
      break;
    case Z_NEED_DICT:
      if (z->dictionary_len == 0) return zlib_error_for_message(z, "Missing dictionary");
      return zlib_error_for_message(z, "Bad dictionary");
    default:
      return zlib_error_for_message(z, "Zlib error");
  }
  return NO_ERROR;
}

static void zlib_close(ctx* c) {
  zlib_ctx* z = &c->u.z;
  if (!z->zlib_init_done) {
    zlib_clear_dictionary(z);
    c->mode = NONE;
    return;
  }
  if (c->mode == DEFLATE || c->mode == GZIP || c->mode == DEFLATERAW) {
    deflateEnd(&z->strm);
  } else if (c->mode == INFLATE || c->mode == GUNZIP || c->mode == INFLATERAW || c->mode == UNZIP) {
    inflateEnd(&z->strm);
  }
  c->mode = NONE;
  zlib_clear_dictionary(z);
}

/* BrotliEncoderContext and BrotliDecoderContext */

/** Init: a new instance with `dictionary` (taken), forgetting the parameters set before. */
static compression_error brotli_init(ctx* c, uint8_t* dictionary, uint32_t dictionary_len) {
  brotli_ctx* b = &c->u.b;
  b->params_len = 0;
  if (c->mode == BROTLI_ENCODE) {
    if (b->prepared != 0) BrotliEncoderDestroyPreparedDictionary(b->prepared);
    b->prepared = 0;
    if (b->enc != 0) BrotliEncoderDestroyInstance(b->enc);
    b->enc = BrotliEncoderCreateInstance(0, 0, 0);
  } else {
    if (b->dec != 0) BrotliDecoderDestroyInstance(b->dec);
    b->dec = BrotliDecoderCreateInstance(0, 0, 0);
  }
  free(b->dictionary);
  b->dictionary = dictionary;
  b->dictionary_len = dictionary_len;
  if (c->mode == BROTLI_ENCODE ? b->enc == 0 : b->dec == 0) {
    return make_error("Could not initialize Brotli instance", "ERR_ZLIB_INITIALIZATION_FAILED", -1);
  }
  if (b->dictionary_len == 0) return NO_ERROR;
  if (c->mode == BROTLI_ENCODE) {
    b->prepared = BrotliEncoderPrepareDictionary(BROTLI_SHARED_DICTIONARY_RAW, b->dictionary_len, b->dictionary, BROTLI_MAX_QUALITY, 0, 0, 0);
    if (b->prepared == 0) return make_error("Failed to prepare brotli dictionary", "ERR_ZLIB_DICTIONARY_LOAD_FAILED", -1);
    if (!BrotliEncoderAttachPreparedDictionary(b->enc, b->prepared)) {
      return make_error("Failed to attach brotli dictionary", "ERR_ZLIB_DICTIONARY_LOAD_FAILED", -1);
    }
  } else if (!BrotliDecoderAttachDictionary(b->dec, BROTLI_SHARED_DICTIONARY_RAW, b->dictionary_len, b->dictionary)) {
    return make_error("Failed to attach brotli dictionary", "ERR_ZLIB_DICTIONARY_LOAD_FAILED", -1);
  }
  return NO_ERROR;
}

static void brotli_work(ctx* c) {
  brotli_ctx* b = &c->u.b;
  const uint8_t* next_in = b->next_in;
  if (c->mode == BROTLI_ENCODE) {
    b->last_enc_result = BrotliEncoderCompressStream(b->enc, (BrotliEncoderOperation)b->flush, &b->avail_in, &next_in, &b->avail_out, &b->next_out, 0);
  } else {
    b->last_dec_result = BrotliDecoderDecompressStream(b->dec, &b->avail_in, &next_in, &b->avail_out, &b->next_out, 0);
    if (b->last_dec_result == BROTLI_DECODER_RESULT_ERROR) {
      b->error = BrotliDecoderGetErrorCode(b->dec);
      strcpy(b->error_string, "ERR_");
      strncat(b->error_string, BrotliDecoderErrorString(b->error), sizeof b->error_string - 5);
    }
  }
  b->next_in = next_in;
}

static compression_error brotli_error_info(const ctx* c) {
  const brotli_ctx* b = &c->u.b;
  if (c->mode == BROTLI_ENCODE) {
    if (!b->last_enc_result) return make_error("Compression failed", "ERR_BROTLI_COMPRESSION_FAILED", -1);
    return NO_ERROR;
  }
  if (b->error != BROTLI_DECODER_NO_ERROR) return make_error("Decompression failed", b->error_string, (int)b->error);
  if (b->flush == BROTLI_OPERATION_FINISH && b->last_dec_result == BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT) {
    return make_error("unexpected end of file", "Z_BUF_ERROR", Z_BUF_ERROR);
  }
  return NO_ERROR;
}

static compression_error brotli_set_param(ctx* c, int key, uint32_t value) {
  brotli_ctx* b = &c->u.b;
  BROTLI_BOOL ok = c->mode == BROTLI_ENCODE ? BrotliEncoderSetParameter(b->enc, (BrotliEncoderParameter)key, value)
                                            : BrotliDecoderSetParameter(b->dec, (BrotliDecoderParameter)key, value);
  if (!ok) return make_error("Setting parameter failed", "ERR_BROTLI_PARAM_SET_FAILED", -1);
  // RecordBrotliParam.
  for (uint32_t i = 0; i < b->params_len; i++) {
    if (b->params[i].key == key) {
      b->params[i].value = value;
      return NO_ERROR;
    }
  }
  b->params = realloc(b->params, (b->params_len + 1) * sizeof(brotli_param));
  b->params[b->params_len].key = key;
  b->params[b->params_len].value = value;
  b->params_len++;
  return NO_ERROR;
}

/** ResetStream: a new instance with the same dictionary and the parameters set since Init. */
static compression_error brotli_reset(ctx* c) {
  brotli_ctx* b = &c->u.b;
  uint32_t params_len = b->params_len;
  brotli_param* params = params_len == 0 ? 0 : malloc(params_len * sizeof(brotli_param));
  if (params_len != 0) memcpy(params, b->params, params_len * sizeof(brotli_param));
  compression_error err = brotli_init(c, copy_bytes(b->dictionary, b->dictionary_len), b->dictionary_len);
  for (uint32_t i = 0; err.code == 0 && i < params_len; i++) err = brotli_set_param(c, params[i].key, params[i].value);
  free(params);
  return err;
}

static void brotli_close(ctx* c) {
  brotli_ctx* b = &c->u.b;
  if (b->enc != 0) BrotliEncoderDestroyInstance(b->enc);
  if (b->prepared != 0) BrotliEncoderDestroyPreparedDictionary(b->prepared);
  if (b->dec != 0) BrotliDecoderDestroyInstance(b->dec);
  b->enc = 0;
  b->prepared = 0;
  b->dec = 0;
  free(b->dictionary);
  b->dictionary = 0;
  b->dictionary_len = 0;
  free(b->params);
  b->params = 0;
  b->params_len = 0;
  c->mode = NONE;
}

/* ZstdCompressContext and ZstdDecompressContext */

static void zstd_clear_error(zstd_ctx* s) {
  s->error = ZSTD_error_no_error;
  s->error_code_string = 0;
  s->error_string = 0;
}

static void zstd_set_error(zstd_ctx* s, ZSTD_ErrorCode error) {
  s->error = error;
  s->error_code_string = zstd_strerror(error);
  s->error_string = ZSTD_getErrorString(error);
}

static compression_error zstd_error_for(size_t result) {
  const ZSTD_ErrorCode error = ZSTD_getErrorCode(result);
  return make_error(ZSTD_getErrorString(error), zstd_strerror(error), (int)error);
}

static compression_error zstd_init(ctx* c, unsigned long long pledged_src_size, const void* dictionary, uint32_t dictionary_len,
                                   int reject_garbage_after_end) {
  zstd_ctx* s = &c->u.s;
  if (c->mode == ZSTD_COMPRESS) {
    s->pledged_src_size = pledged_src_size;
    s->frame_ended = 0;
    s->frame_complete = 1;
    s->frame_output_emitted = 0;
    s->has_consumed_src_size = pledged_src_size != ZSTD_CONTENTSIZE_UNKNOWN;
    s->consumed_src_size = 0;
    ZSTD_freeCCtx(s->cctx);
    s->cctx = ZSTD_createCCtx();
    if (s->cctx == 0) return make_error("Could not initialize zstd instance", "ERR_ZLIB_INITIALIZATION_FAILED", -1);
    if (dictionary_len != 0 && ZSTD_isError(ZSTD_CCtx_loadDictionary(s->cctx, dictionary, dictionary_len))) {
      return make_error("Failed to load zstd dictionary", "ERR_ZLIB_DICTIONARY_LOAD_FAILED", -1);
    }
    if (ZSTD_isError(ZSTD_CCtx_setPledgedSrcSize(s->cctx, pledged_src_size))) {
      return make_error("Could not set pledged src size", "ERR_ZLIB_INITIALIZATION_FAILED", -1);
    }
    return NO_ERROR;
  }
  s->frame_complete = 0;
  s->decoding_frame_after_complete = 0;
  s->reject_garbage_after_end = reject_garbage_after_end;
  s->ignoring_trailing_input = 0;
  s->frame_prefix_size = 0;
  s->possible_frame_types = 0;
  ZSTD_freeDCtx(s->dctx);
  s->dctx = ZSTD_createDCtx();
  if (s->dctx == 0) return make_error("Could not initialize zstd instance", "ERR_ZLIB_INITIALIZATION_FAILED", -1);
  if (dictionary_len != 0 && ZSTD_isError(ZSTD_DCtx_loadDictionary(s->dctx, dictionary, dictionary_len))) {
    return make_error("Failed to load zstd dictionary", "ERR_ZLIB_DICTIONARY_LOAD_FAILED", -1);
  }
  return NO_ERROR;
}

/** ResetStream: ZSTD_reset_session_only, keeping the dictionary and parameters. */
static compression_error zstd_reset(ctx* c) {
  zstd_ctx* s = &c->u.s;
  if (c->mode == ZSTD_COMPRESS) {
    // Bytes already written out cannot be taken back: refuse when the incomplete frame has emitted some.
    if (!s->frame_complete && s->frame_output_emitted) {
      return make_error("Cannot reset a zstd stream with an incomplete frame; end the frame or discard the output produced so far",
                        "ERR_ZLIB_INCOMPLETE_FRAME", ZSTD_error_stage_wrong);
    }
    size_t result = ZSTD_CCtx_reset(s->cctx, ZSTD_reset_session_only);
    if (ZSTD_isError(result)) return zstd_error_for(result);
    result = ZSTD_CCtx_setPledgedSrcSize(s->cctx, s->pledged_src_size);
    if (ZSTD_isError(result)) return zstd_error_for(result);
    s->has_consumed_src_size = s->pledged_src_size != ZSTD_CONTENTSIZE_UNKNOWN;
    s->consumed_src_size = 0;
    s->frame_ended = 0;
    s->frame_complete = 1;
    s->frame_output_emitted = 0;
    zstd_clear_error(s);
    return NO_ERROR;
  }
  const size_t result = ZSTD_DCtx_reset(s->dctx, ZSTD_reset_session_only);
  if (ZSTD_isError(result)) return zstd_error_for(result);
  s->frame_complete = 0;
  s->decoding_frame_after_complete = 0;
  s->ignoring_trailing_input = 0;
  s->frame_prefix_size = 0;
  s->possible_frame_types = 0;
  zstd_clear_error(s);
  return NO_ERROR;
}

static void zstd_compress_work(zstd_ctx* s) {
  // Ending an already ended frame would append an empty one.
  if (s->frame_ended && s->input.size == 0) return;
  // Zstd overrides a configured pledge when the first call uses ZSTD_e_end.
  const size_t input_pos = s->input.pos;
  const size_t remaining = ZSTD_compressStream2(s->cctx, &s->output, &s->input, (ZSTD_EndDirective)s->flush);
  if (s->has_consumed_src_size) s->consumed_src_size += s->input.pos - input_pos;
  s->frame_ended = remaining == 0 && s->flush == ZSTD_e_end;
  if (s->output.pos > 0) s->frame_output_emitted = 1;
  if (ZSTD_isError(remaining)) {
    zstd_set_error(s, ZSTD_getErrorCode(remaining));
    s->frame_complete = 0;
  } else if (remaining == 0 && s->flush == ZSTD_e_end) {
    s->frame_complete = 1;
    s->frame_output_emitted = 0;
    if (s->has_consumed_src_size) {
      s->has_consumed_src_size = 0;
      if (s->consumed_src_size != s->pledged_src_size) zstd_set_error(s, ZSTD_error_srcSize_wrong);
    }
  } else {
    s->frame_complete = 0;
  }
}

static void zstd_decompress_work(zstd_ctx* s) {
  if (s->ignoring_trailing_input) return;
  // The JS processing loop retries with an empty input buffer when the previous call filled the
  // output buffer; that retry is not the start of a new, incomplete frame.
  if (s->frame_complete && s->input.size == 0) return;
  do {
    if (s->frame_complete) {
      s->decoding_frame_after_complete = 1;
      s->frame_prefix_size = 0;
      s->possible_frame_types = 3;
    }
    if (s->decoding_frame_after_complete && s->frame_prefix_size < 4) {
      static const uint8_t zstd_magic[] = {0x28, 0xb5, 0x2f, 0xfd};
      static const uint8_t skippable_magic[] = {0x50, 0x2a, 0x4d, 0x18};
      const uint8_t* data = (const uint8_t*)s->input.src;
      size_t input_prefix_offset = 0;
      while (s->frame_prefix_size < 4 && s->input.pos + input_prefix_offset < s->input.size) {
        const size_t index = s->frame_prefix_size;
        const uint8_t byte = data[s->input.pos + input_prefix_offset];
        if (byte != zstd_magic[index]) s->possible_frame_types &= (uint8_t)~1;
        if ((index == 0 && (byte & 0xf0) != skippable_magic[0]) || (index != 0 && byte != skippable_magic[index])) {
          s->possible_frame_types &= (uint8_t)~2;
        }
        s->frame_prefix_size++;
        input_prefix_offset++;
      }
      if (s->possible_frame_types == 0) {
        s->frame_complete = 1;
        s->decoding_frame_after_complete = 0;
        if (s->reject_garbage_after_end) {
          s->error = ZSTD_error_GENERIC;
          s->error_code_string = "ERR_TRAILING_JUNK_AFTER_STREAM_END";
          s->error_string = "Trailing junk found after the end of the compressed stream";
        } else {
          s->ignoring_trailing_input = 1;
        }
        return;
      }
    }
    const size_t ret = ZSTD_decompressStream(s->dctx, &s->output, &s->input);
    if (ZSTD_isError(ret)) {
      s->frame_complete = 0;
      zstd_set_error(s, ZSTD_getErrorCode(ret));
      return;
    }
    s->frame_complete = ret == 0;
    if (s->frame_complete) s->decoding_frame_after_complete = 0;
  } while (s->frame_complete && s->input.pos < s->input.size && s->output.pos < s->output.size);
}

static void zstd_work(ctx* c) {
  if (c->mode == ZSTD_COMPRESS) zstd_compress_work(&c->u.s);
  else zstd_decompress_work(&c->u.s);
}

static compression_error zstd_error_info(const ctx* c) {
  const zstd_ctx* s = &c->u.s;
  if (s->error != ZSTD_error_no_error) return make_error(s->error_string, s->error_code_string, (int)s->error);
  if (c->mode != ZSTD_DECOMPRESS) return NO_ERROR;
  if (s->flush == ZSTD_e_end && !s->frame_complete && s->input.pos == s->input.size && s->output.pos < s->output.size) {
    if (s->decoding_frame_after_complete && s->frame_prefix_size < 4) {
      if (s->reject_garbage_after_end) {
        return make_error("Trailing junk found after the end of the compressed stream", "ERR_TRAILING_JUNK_AFTER_STREAM_END", -1);
      }
      return NO_ERROR;
    }
    return make_error("unexpected end of file", "Z_BUF_ERROR", Z_BUF_ERROR);
  }
  return NO_ERROR;
}

static compression_error zstd_set_param(ctx* c, int key, int value) {
  zstd_ctx* s = &c->u.s;
  size_t result = c->mode == ZSTD_COMPRESS ? ZSTD_CCtx_setParameter(s->cctx, (ZSTD_cParameter)key, value)
                                           : ZSTD_DCtx_setParameter(s->dctx, (ZSTD_dParameter)key, value);
  if (ZSTD_isError(result)) return make_error("Setting parameter failed", "ERR_ZSTD_PARAM_SET_FAILED", -1);
  return NO_ERROR;
}

static void zstd_close(ctx* c) {
  zstd_ctx* s = &c->u.s;
  ZSTD_freeCCtx(s->cctx);
  ZSTD_freeDCtx(s->dctx);
  s->cctx = 0;
  s->dctx = 0;
}

/* The exported surface. Calls that can fail write a compression_error into `error` and return 1. */

static int report(compression_error e, compression_error* out) {
  *out = e;
  return e.code != 0;
}

static enum node_zlib_mode kind_of(enum node_zlib_mode mode) {
  if (mode == BROTLI_ENCODE || mode == BROTLI_DECODE) return BROTLI_ENCODE;
  if (mode == ZSTD_COMPRESS || mode == ZSTD_DECOMPRESS) return ZSTD_COMPRESS;
  return DEFLATE;
}

EXPORT("nz_malloc") void* nz_malloc(uint32_t size) { return malloc(size); }
EXPORT("nz_free") void nz_free(void* p) { free(p); }

EXPORT("nz_create") ctx* nz_create(int32_t mode) {
  ctx* c = calloc(1, sizeof(ctx));
  c->mode = (enum node_zlib_mode)mode;
  c->kind = kind_of(c->mode);
  if (c->kind == DEFLATE) c->u.z.auto_detect = c->mode == UNZIP;
  if (c->kind == BROTLI_ENCODE) c->u.b.last_dec_result = BROTLI_DECODER_RESULT_SUCCESS;
  return c;
}

/** Init; `reject_garbage_after_end` is init's optional eighth argument (0 when not given). */
EXPORT("nz_zlib_init")
void nz_zlib_init(ctx* c, int32_t level, int32_t window_bits, int32_t mem_level, int32_t strategy, const uint8_t* dictionary, uint32_t dictionary_len,
                  int32_t reject_garbage_after_end) {
  zlib_ctx* z = &c->u.z;
  z->level = level;
  z->window_bits = window_bits;
  z->mem_level = mem_level;
  z->strategy = strategy;
  z->reject_garbage_after_end = reject_garbage_after_end != 0;
  z->flush = Z_NO_FLUSH;
  z->err = Z_OK;
  z->stream_complete = 1;
  z->output_emitted = 0;
  if (c->mode == GZIP || c->mode == GUNZIP) z->window_bits += 16;
  if (c->mode == UNZIP) z->window_bits += 32;
  if (c->mode == DEFLATERAW || c->mode == INFLATERAW) z->window_bits *= -1;
  z->dictionary = copy_bytes(dictionary, dictionary_len);
  z->dictionary_len = dictionary_len;
}

EXPORT("nz_zlib_params") int nz_zlib_params(ctx* c, int32_t level, int32_t strategy, compression_error* error) {
  zlib_ctx* z = &c->u.z;
  if (zlib_init_zlib(c) && z->err != Z_OK) return report(zlib_error_for_message(z, "Failed to init stream before set parameters"), error);
  z->err = Z_OK;
  if (c->mode == DEFLATE || c->mode == DEFLATERAW) z->err = deflateParams(&z->strm, level, strategy);
  if (z->err != Z_OK && z->err != Z_BUF_ERROR) return report(zlib_error_for_message(z, "Failed to set parameters"), error);
  return report(NO_ERROR, error);
}

EXPORT("nz_brotli_init") int nz_brotli_init(ctx* c, const uint8_t* dictionary, uint32_t dictionary_len, compression_error* error) {
  return report(brotli_init(c, copy_bytes(dictionary, dictionary_len), dictionary_len), error);
}

EXPORT("nz_brotli_set_param") int nz_brotli_set_param(ctx* c, int32_t key, uint32_t value, compression_error* error) {
  return report(brotli_set_param(c, key, value), error);
}

/** Init; `reject_garbage_after_end` is init's optional sixth argument (0 when not given). */
EXPORT("nz_zstd_init")
int nz_zstd_init(ctx* c, double pledged_src_size, const uint8_t* dictionary, uint32_t dictionary_len, compression_error* error,
                 int32_t reject_garbage_after_end) {
  unsigned long long pledged = pledged_src_size < 0 ? ZSTD_CONTENTSIZE_UNKNOWN : (unsigned long long)pledged_src_size;
  return report(zstd_init(c, pledged, dictionary, dictionary_len, reject_garbage_after_end != 0), error);
}

EXPORT("nz_zstd_set_param") int nz_zstd_set_param(ctx* c, int32_t key, int32_t value, compression_error* error) {
  return report(zstd_set_param(c, key, value), error);
}

EXPORT("nz_set_buffers") void nz_set_buffers(ctx* c, uint8_t* in, uint32_t in_len, uint8_t* out, uint32_t out_len, int32_t flush) {
  switch (c->kind) {
    case BROTLI_ENCODE:
      c->u.b.next_in = in;
      c->u.b.avail_in = in_len;
      c->u.b.next_out = out;
      c->u.b.avail_out = out_len;
      c->u.b.flush = flush;
      break;
    case ZSTD_COMPRESS:
      c->u.s.input.src = in;
      c->u.s.input.size = in_len;
      c->u.s.input.pos = 0;
      c->u.s.output.dst = out;
      c->u.s.output.size = out_len;
      c->u.s.output.pos = 0;
      c->u.s.flush = flush;
      break;
    default:
      c->u.z.strm.next_in = in;
      c->u.z.strm.avail_in = in_len;
      c->u.z.strm.next_out = out;
      c->u.z.strm.avail_out = out_len;
      c->u.z.flush = flush;
      break;
  }
}

EXPORT("nz_work") void nz_work(ctx* c) {
  switch (c->kind) {
    case BROTLI_ENCODE: brotli_work(c); break;
    case ZSTD_COMPRESS: zstd_work(c); break;
    default: zlib_work(c); break;
  }
}

EXPORT("nz_avail_in") uint32_t nz_avail_in(const ctx* c) {
  switch (c->kind) {
    case BROTLI_ENCODE: return (uint32_t)c->u.b.avail_in;
    case ZSTD_COMPRESS: return (uint32_t)(c->u.s.input.size - c->u.s.input.pos);
    default: return c->u.z.strm.avail_in;
  }
}

EXPORT("nz_avail_out") uint32_t nz_avail_out(const ctx* c) {
  switch (c->kind) {
    case BROTLI_ENCODE: return (uint32_t)c->u.b.avail_out;
    case ZSTD_COMPRESS: return (uint32_t)(c->u.s.output.size - c->u.s.output.pos);
    default: return c->u.z.strm.avail_out;
  }
}

EXPORT("nz_error") int nz_error(const ctx* c, compression_error* error) {
  switch (c->kind) {
    case BROTLI_ENCODE: return report(brotli_error_info(c), error);
    case ZSTD_COMPRESS: return report(zstd_error_info(c), error);
    default: return report(zlib_error_info(c), error);
  }
}

EXPORT("nz_reset") int nz_reset(ctx* c, compression_error* error) {
  switch (c->kind) {
    case BROTLI_ENCODE: return report(brotli_reset(c), error);
    case ZSTD_COMPRESS: return report(zstd_reset(c), error);
    default: return report(zlib_reset_stream(c), error);
  }
}

EXPORT("nz_close") void nz_close(ctx* c) {
  switch (c->kind) {
    case BROTLI_ENCODE: brotli_close(c); break;
    case ZSTD_COMPRESS: zstd_close(c); break;
    default: zlib_close(c); break;
  }
}

EXPORT("nz_destroy") void nz_destroy(ctx* c) {
  nz_close(c);
  free(c);
}

EXPORT("nz_crc32") uint32_t nz_crc32(uint32_t value, const uint8_t* data, uint32_t len) {
  return (uint32_t)crc32(value, data, len);
}

/** crc32c (CRC-32C, Castagnoli, as absl::ExtendCrc32c computes it): `value` extended over the bytes. */
EXPORT("nz_crc32c") uint32_t nz_crc32c(uint32_t value, const uint8_t* data, uint32_t len) {
  static uint32_t table[256];
  if (table[1] == 0) {
    for (uint32_t i = 0; i < 256; i++) {
      uint32_t crc = i;
      for (int bit = 0; bit < 8; bit++) crc = (crc >> 1) ^ (0x82f63b78u & (0u - (crc & 1)));
      table[i] = crc;
    }
  }
  uint32_t crc = ~value;
  for (uint32_t i = 0; i < len; i++) crc = table[(crc ^ data[i]) & 0xff] ^ (crc >> 8);
  return ~crc;
}

EXPORT("nz_zlib_version") const char* nz_zlib_version(void) { return ZLIB_VERSION; }
