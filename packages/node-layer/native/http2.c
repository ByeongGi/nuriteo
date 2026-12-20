// The nghttp2 side of Node v26.15.1's src/node_http2.cc in C. Node's Http2Session owns an nghttp2_session,
// sets the callbacks below, and turns each into a call on its JS objects; here the session state
// that has to be read from nghttp2's structs is flattened into a u32 table, and each callback calls
// the matching h2_js_* import, where packages/node-layer/src/bindings/http2.ts does what
// node_http2.cc does in that callback. Submissions take header blocks in Node's packed form
// ("name\0value\0" and a flags byte per pair, as NgHeaders reads them) and build the nghttp2_nv
// arrays as NgHeaders does. Allocations are counted per session, as NgLibMemoryManager counts them.
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include <nghttp2/nghttp2.h>

#define EXPORT(name) __attribute__((export_name(#name)))
#define IMPORT(name) __attribute__((import_module("http2"), import_name(name)))

typedef struct h2 h2_t;

IMPORT("begin_headers") int32_t h2_js_begin_headers(h2_t *h, int32_t id, int32_t category);
IMPORT("header") int32_t h2_js_header(h2_t *h, int32_t id, const uint8_t *name, size_t name_len, const uint8_t *value, size_t value_len, uint32_t flags);
IMPORT("frame_recv") int32_t h2_js_frame_recv(h2_t *h);
IMPORT("invalid_frame") int32_t h2_js_invalid_frame(h2_t *h, int32_t lib_error);
IMPORT("stream_close") void h2_js_stream_close(h2_t *h, int32_t id, uint32_t code);
IMPORT("data_chunk") int32_t h2_js_data_chunk(h2_t *h, int32_t id, const uint8_t *data, size_t len);
IMPORT("frame_not_send") void h2_js_frame_not_send(h2_t *h, int32_t stream_id, int32_t frame_id, int32_t type, int32_t error);
IMPORT("goaway_sent") void h2_js_goaway_sent(h2_t *h);
IMPORT("error") void h2_js_error(h2_t *h, int32_t lib_error);
IMPORT("send_data") int32_t h2_js_send_data(h2_t *h, int32_t id, const uint8_t *framehd, size_t length, size_t padlen);
IMPORT("read_data") int32_t h2_js_read_data(h2_t *h, int32_t id, size_t length, uint32_t *flags);

/* src/node_http2.h PaddingStrategy. */
enum { PADDING_STRATEGY_NONE, PADDING_STRATEGY_ALIGNED, PADDING_STRATEGY_MAX };

/*
 * src/node_http2_state.h Http2OptionsIndex, up to IDX_OPTIONS_STRICT_HTTP_FIELD_WHITESPACE_VALIDATION:
 * the table h2_new reads ends with the flags there. Node 26's IDX_OPTIONS_CONNECTION_WINDOW_SIZE is
 * not in it; the binding applies it with h2_set_local_window_size as the Http2Session constructor does.
 */
enum {
  IDX_OPTIONS_MAX_DEFLATE_DYNAMIC_TABLE_SIZE,
  IDX_OPTIONS_MAX_RESERVED_REMOTE_STREAMS,
  IDX_OPTIONS_MAX_SEND_HEADER_BLOCK_LENGTH,
  IDX_OPTIONS_PEER_MAX_CONCURRENT_STREAMS,
  IDX_OPTIONS_PADDING_STRATEGY,
  IDX_OPTIONS_MAX_HEADER_LIST_PAIRS,
  IDX_OPTIONS_MAX_OUTSTANDING_PINGS,
  IDX_OPTIONS_MAX_OUTSTANDING_SETTINGS,
  IDX_OPTIONS_MAX_SESSION_MEMORY,
  IDX_OPTIONS_MAX_SETTINGS,
  IDX_OPTIONS_STREAM_RESET_RATE,
  IDX_OPTIONS_STREAM_RESET_BURST,
  IDX_OPTIONS_STRICT_HTTP_FIELD_WHITESPACE_VALIDATION,
  IDX_OPTIONS_FLAGS
};

/* The frame h2_js_frame_recv reports, one u32 per slot. */
enum {
  F_TYPE,
  F_FLAGS,
  F_ID,
  F_LENGTH,
  F_A,      /* PRIORITY: dependency; GOAWAY: error code; SETTINGS: entry count; ALTSVC: origin; ORIGIN: entry count */
  F_B,      /* PRIORITY: weight; GOAWAY: last stream id; SETTINGS: entries; ALTSVC: origin length; ORIGIN: entries */
  F_C,      /* PRIORITY: exclusive; GOAWAY: opaque data; PING: opaque data; ALTSVC: field value */
  F_D,      /* GOAWAY: opaque data length; ALTSVC: field value length */
  F_SEND,   /* h2_mem_send: where the bytes are */
  F_SLOTS
};

struct h2 {
  nghttp2_session *session;
  uint32_t frame[F_SLOTS];
  double memory;
  int padding;
  uint32_t frames_sent;
  /* Set by the binding once the session's i/o stream is closing (OnBeginFrame's IsClosing). */
  int input_closing;
  /* Whether OnBeginFrame stopped the current receive (receive_aborted_). */
  int receive_aborted;
};

/* NgLibMemoryManager: each allocation carries its size, so the session can count what nghttp2 holds. */
static void *h2_malloc(size_t size, void *user) {
  h2_t *h = user;
  size_t *at = malloc(size + sizeof(size_t) * 2);
  if (at == NULL) return NULL;
  at[0] = size;
  h->memory += (double)size;
  return at + 2;
}

static void h2_free(void *pointer, void *user) {
  if (pointer == NULL) return;
  h2_t *h = user;
  size_t *at = (size_t *)pointer - 2;
  h->memory -= (double)at[0];
  free(at);
}

static void *h2_calloc(size_t count, size_t size, void *user) {
  size_t total = count * size;
  if (size != 0 && total / size != count) return NULL;
  void *pointer = h2_malloc(total, user);
  if (pointer != NULL) memset(pointer, 0, total);
  return pointer;
}

static void *h2_realloc(void *pointer, size_t size, void *user) {
  if (pointer == NULL) return h2_malloc(size, user);
  h2_t *h = user;
  size_t *at = (size_t *)pointer - 2;
  size_t previous = at[0];
  size_t *moved = realloc(at, size + sizeof(size_t) * 2);
  if (moved == NULL) return NULL;
  moved[0] = size;
  h->memory += (double)size - (double)previous;
  return moved + 2;
}

/* GetFrameID: a push promise's headers belong to the promised stream. */
static int32_t frame_id(const nghttp2_frame *frame) {
  return frame->hd.type == NGHTTP2_PUSH_PROMISE ? frame->push_promise.promised_stream_id : frame->hd.stream_id;
}

/* OnBeginFrame: once the socket is closing (a callback on a previous frame destroyed it), no more input is processed. */
static int on_begin_frame(nghttp2_session *session, const nghttp2_frame_hd *hd, void *user) {
  h2_t *h = user;
  if (h->input_closing) {
    h->receive_aborted = 1;
    return NGHTTP2_ERR_CALLBACK_FAILURE;
  }
  return 0;
}

static int on_begin_headers(nghttp2_session *session, const nghttp2_frame *frame, void *user) {
  return h2_js_begin_headers(user, frame_id(frame), frame->headers.cat);
}

static int on_header(nghttp2_session *session, const nghttp2_frame *frame, nghttp2_rcbuf *name, nghttp2_rcbuf *value, uint8_t flags, void *user) {
  nghttp2_vec n = nghttp2_rcbuf_get_buf(name);
  nghttp2_vec v = nghttp2_rcbuf_get_buf(value);
  return h2_js_header(user, frame_id(frame), n.base, n.len, v.base, v.len, flags);
}

static int on_frame_recv(nghttp2_session *session, const nghttp2_frame *frame, void *user) {
  h2_t *h = user;
  uint32_t *f = h->frame;
  memset(f, 0, sizeof(uint32_t) * F_SEND);
  f[F_TYPE] = frame->hd.type;
  f[F_FLAGS] = frame->hd.flags;
  f[F_ID] = (uint32_t)frame_id(frame);
  f[F_LENGTH] = (uint32_t)frame->hd.length;
  switch (frame->hd.type) {
    case NGHTTP2_PRIORITY:
      f[F_A] = (uint32_t)frame->priority.pri_spec.stream_id;
      f[F_B] = (uint32_t)frame->priority.pri_spec.weight;
      f[F_C] = frame->priority.pri_spec.exclusive;
      break;
    case NGHTTP2_GOAWAY:
      f[F_A] = frame->goaway.error_code;
      f[F_B] = (uint32_t)frame->goaway.last_stream_id;
      f[F_C] = (uint32_t)(uintptr_t)frame->goaway.opaque_data;
      f[F_D] = (uint32_t)frame->goaway.opaque_data_len;
      break;
    case NGHTTP2_PING:
      f[F_C] = (uint32_t)(uintptr_t)frame->ping.opaque_data;
      break;
    case NGHTTP2_SETTINGS:
      f[F_A] = (uint32_t)frame->settings.niv;
      f[F_B] = (uint32_t)(uintptr_t)frame->settings.iv;
      break;
    case NGHTTP2_ALTSVC: {
      const nghttp2_ext_altsvc *altsvc = frame->ext.payload;
      f[F_A] = (uint32_t)(uintptr_t)altsvc->origin;
      f[F_B] = (uint32_t)altsvc->origin_len;
      f[F_C] = (uint32_t)(uintptr_t)altsvc->field_value;
      f[F_D] = (uint32_t)altsvc->field_value_len;
      break;
    }
    case NGHTTP2_ORIGIN: {
      const nghttp2_ext_origin *origin = frame->ext.payload;
      f[F_A] = (uint32_t)origin->nov;
      f[F_B] = (uint32_t)(uintptr_t)origin->ov;
      break;
    }
    default:
      break;
  }
  return h2_js_frame_recv(h);
}

static int on_invalid_frame(nghttp2_session *session, const nghttp2_frame *frame, int lib_error, void *user) {
  return h2_js_invalid_frame(user, lib_error);
}

static int on_stream_close(nghttp2_session *session, int32_t id, uint32_t code, void *user) {
  h2_js_stream_close(user, id, code);
  return 0;
}

static int on_data_chunk(nghttp2_session *session, uint8_t flags, int32_t id, const uint8_t *data, size_t len, void *user) {
  return h2_js_data_chunk(user, id, data, len);
}

static int on_frame_not_send(nghttp2_session *session, const nghttp2_frame *frame, int error, void *user) {
  h2_js_frame_not_send(user, frame->hd.stream_id, frame_id(frame), frame->hd.type, error);
  return 0;
}

static int on_frame_send(nghttp2_session *session, const nghttp2_frame *frame, void *user) {
  h2_t *h = user;
  h->frames_sent += 1;
  if (frame->hd.type == NGHTTP2_GOAWAY) h2_js_goaway_sent(h);
  return 0;
}

/* OnInvalidHeader: invalid header fields are ignored rather than resetting the stream. */
static int on_invalid_header(nghttp2_session *session, const nghttp2_frame *frame, nghttp2_rcbuf *name, nghttp2_rcbuf *value, uint8_t flags, void *user) {
  return 0;
}

/* OnNghttpError: only a peer that is not speaking HTTP/2 is reported. */
static int on_error(nghttp2_session *session, int lib_error, const char *message, size_t len, void *user) {
  if (lib_error == NGHTTP2_ERR_SETTINGS_EXPECTED) h2_js_error(user, NGHTTP2_ERR_PROTO);
  return 0;
}

static int on_send_data(nghttp2_session *session, nghttp2_frame *frame, const uint8_t *framehd, size_t length, nghttp2_data_source *source, void *user) {
  return h2_js_send_data(user, frame->hd.stream_id, framehd, length, frame->data.padlen);
}

/* OnSelectPadding with OnDWordAlignedPadding and OnMaxFrameSizePadding. */
static ssize_t on_select_padding(nghttp2_session *session, const nghttp2_frame *frame, size_t max_payload, void *user) {
  h2_t *h = user;
  size_t length = frame->hd.length;
  switch (h->padding) {
    case PADDING_STRATEGY_MAX:
      return (ssize_t)max_payload;
    case PADDING_STRATEGY_ALIGNED: {
      size_t r = (length + 9) % 8;
      if (r == 0) return (ssize_t)length;
      size_t pad = length + (8 - r);
      return (ssize_t)(pad < max_payload ? pad : max_payload);
    }
    default:
      return (ssize_t)length;
  }
}

static ssize_t on_read_data(nghttp2_session *session, int32_t id, uint8_t *buf, size_t length, uint32_t *flags, nghttp2_data_source *source, void *user) {
  return h2_js_read_data(user, id, length, flags);
}

/* Http2Options: the nghttp2 options Node sets from optionsBuffer; the rest stays on the JS side. */
static nghttp2_option *session_options(int client, const uint32_t *buffer) {
  nghttp2_option *option;
  if (nghttp2_option_new(&option) != 0) return NULL;
  nghttp2_option_set_no_closed_streams(option, 1);
  nghttp2_option_set_no_auto_window_update(option, 1);
  if (client) {
    nghttp2_option_set_builtin_recv_extension_type(option, NGHTTP2_ALTSVC);
    nghttp2_option_set_builtin_recv_extension_type(option, NGHTTP2_ORIGIN);
  }
  uint32_t flags = buffer[IDX_OPTIONS_FLAGS];
  if (flags & (1 << IDX_OPTIONS_MAX_DEFLATE_DYNAMIC_TABLE_SIZE)) nghttp2_option_set_max_deflate_dynamic_table_size(option, buffer[IDX_OPTIONS_MAX_DEFLATE_DYNAMIC_TABLE_SIZE]);
  if (flags & (1 << IDX_OPTIONS_MAX_RESERVED_REMOTE_STREAMS)) nghttp2_option_set_max_reserved_remote_streams(option, buffer[IDX_OPTIONS_MAX_RESERVED_REMOTE_STREAMS]);
  if (flags & (1 << IDX_OPTIONS_MAX_SEND_HEADER_BLOCK_LENGTH)) nghttp2_option_set_max_send_header_block_length(option, buffer[IDX_OPTIONS_MAX_SEND_HEADER_BLOCK_LENGTH]);
  nghttp2_option_set_peer_max_concurrent_streams(option, 100);
  if (flags & (1 << IDX_OPTIONS_PEER_MAX_CONCURRENT_STREAMS)) nghttp2_option_set_peer_max_concurrent_streams(option, buffer[IDX_OPTIONS_PEER_MAX_CONCURRENT_STREAMS]);
  if (flags & (1 << IDX_OPTIONS_STRICT_HTTP_FIELD_WHITESPACE_VALIDATION)) {
    nghttp2_option_set_no_rfc9113_leading_and_trailing_ws_validation(option, (int)buffer[IDX_OPTIONS_STRICT_HTTP_FIELD_WHITESPACE_VALIDATION]);
  }
  if (flags & (1 << IDX_OPTIONS_MAX_SETTINGS)) nghttp2_option_set_max_settings(option, buffer[IDX_OPTIONS_MAX_SETTINGS]);
  if ((flags & (1 << IDX_OPTIONS_STREAM_RESET_BURST)) && (flags & (1 << IDX_OPTIONS_STREAM_RESET_RATE))) {
    nghttp2_option_set_stream_reset_rate_limit(option, buffer[IDX_OPTIONS_STREAM_RESET_BURST], buffer[IDX_OPTIONS_STREAM_RESET_RATE]);
  }
  return option;
}

/* `type` is Node's SessionType: 0 server, 1 client. */
EXPORT(h2_new) h2_t *h2_new(int32_t type, const uint32_t *options) {
  h2_t *h = calloc(1, sizeof(h2_t));
  if (h == NULL) return NULL;
  uint32_t flags = options[IDX_OPTIONS_FLAGS];
  h->padding = (flags & (1 << IDX_OPTIONS_PADDING_STRATEGY)) ? (int)options[IDX_OPTIONS_PADDING_STRATEGY] : PADDING_STRATEGY_NONE;
  nghttp2_session_callbacks *callbacks;
  if (nghttp2_session_callbacks_new(&callbacks) != 0) {
    free(h);
    return NULL;
  }
  nghttp2_session_callbacks_set_on_begin_frame_callback(callbacks, on_begin_frame);
  nghttp2_session_callbacks_set_on_begin_headers_callback(callbacks, on_begin_headers);
  nghttp2_session_callbacks_set_on_header_callback2(callbacks, on_header);
  nghttp2_session_callbacks_set_on_frame_recv_callback(callbacks, on_frame_recv);
  nghttp2_session_callbacks_set_on_stream_close_callback(callbacks, on_stream_close);
  nghttp2_session_callbacks_set_on_data_chunk_recv_callback(callbacks, on_data_chunk);
  nghttp2_session_callbacks_set_on_frame_not_send_callback(callbacks, on_frame_not_send);
  nghttp2_session_callbacks_set_on_invalid_header_callback2(callbacks, on_invalid_header);
  nghttp2_session_callbacks_set_error_callback2(callbacks, on_error);
  nghttp2_session_callbacks_set_send_data_callback(callbacks, on_send_data);
  nghttp2_session_callbacks_set_on_invalid_frame_recv_callback(callbacks, on_invalid_frame);
  nghttp2_session_callbacks_set_on_frame_send_callback(callbacks, on_frame_send);
  if (h->padding != PADDING_STRATEGY_NONE) nghttp2_session_callbacks_set_select_padding_callback(callbacks, on_select_padding);
  nghttp2_option *option = session_options(type == 1, options);
  nghttp2_mem mem = {h, h2_malloc, h2_free, h2_calloc, h2_realloc};
  int rv = option == NULL ? -1
           : type == 1    ? nghttp2_session_client_new3(&h->session, callbacks, h, option, &mem)
                          : nghttp2_session_server_new3(&h->session, callbacks, h, option, &mem);
  nghttp2_session_callbacks_del(callbacks);
  if (option != NULL) nghttp2_option_del(option);
  if (rv != 0) {
    free(h);
    return NULL;
  }
  return h;
}

EXPORT(h2_delete) void h2_delete(h2_t *h) {
  nghttp2_session_del(h->session);
  free(h);
}

EXPORT(h2_frame) uint32_t *h2_frame(h2_t *h) { return h->frame; }

EXPORT(h2_memory) double h2_memory(h2_t *h) { return h->memory; }

EXPORT(h2_frames_sent) uint32_t h2_frames_sent(h2_t *h) { return h->frames_sent; }

EXPORT(h2_mem_recv) int32_t h2_mem_recv(h2_t *h, const uint8_t *in, size_t len) { return (int32_t)nghttp2_session_mem_recv(h->session, in, len); }

/** The session's i/o stream is closing (1) or not (0); OnBeginFrame then refuses further frames. */
EXPORT(h2_set_input_closing) void h2_set_input_closing(h2_t *h, int32_t closing) { h->input_closing = closing != 0; }

/** receive_aborted_: whether OnBeginFrame stopped a receive since the session was created. */
EXPORT(h2_receive_aborted) int32_t h2_receive_aborted(h2_t *h) { return h->receive_aborted; }

/* One chunk of what nghttp2 has to send; its address is in the frame table's F_SEND slot. */
EXPORT(h2_mem_send) int32_t h2_mem_send(h2_t *h) {
  const uint8_t *data = NULL;
  ssize_t n = nghttp2_session_mem_send(h->session, &data);
  h->frame[F_SEND] = (uint32_t)(uintptr_t)data;
  return (int32_t)n;
}

EXPORT(h2_want_read) int32_t h2_want_read(h2_t *h) { return nghttp2_session_want_read(h->session); }
EXPORT(h2_want_write) int32_t h2_want_write(h2_t *h) { return nghttp2_session_want_write(h->session); }

/*
 * NgHeaders: `count` pairs of NUL-terminated name and value, each followed by a flags byte. A block
 * with more pairs than it claims becomes one empty pair, as NgHeaders does with a malformed block.
 */
static nghttp2_nv *headers(uint8_t *contents, size_t length, size_t *count) {
  if (*count == 0) return NULL;
  nghttp2_nv *nva = malloc(*count * sizeof(nghttp2_nv));
  if (nva == NULL) return NULL;
  static uint8_t zero = '\0';
  size_t n = 0;
  for (uint8_t *p = contents; p < contents + length; n++) {
    if (n >= *count) {
      nva[0].name = nva[0].value = &zero;
      nva[0].namelen = nva[0].valuelen = 1;
      nva[0].flags = 0;
      *count = 1;
      return nva;
    }
    nva[n].name = p;
    nva[n].namelen = strlen((char *)p);
    p += nva[n].namelen + 1;
    nva[n].value = p;
    nva[n].valuelen = strlen((char *)p);
    p += nva[n].valuelen + 1;
    nva[n].flags = *p;
    p++;
  }
  return nva;
}

static nghttp2_data_provider provider(void) {
  nghttp2_data_provider prd;
  prd.source.ptr = NULL;
  prd.read_callback = on_read_data;
  return prd;
}

EXPORT(h2_submit_request)
int32_t h2_submit_request(h2_t *h, int32_t parent, int32_t weight, int32_t exclusive, uint8_t *contents, size_t length, size_t count, int32_t empty) {
  nghttp2_priority_spec spec;
  nghttp2_priority_spec_init(&spec, parent, weight, exclusive);
  nghttp2_nv *nva = headers(contents, length, &count);
  nghttp2_data_provider prd = provider();
  int32_t rv = nghttp2_submit_request(h->session, &spec, nva, count, empty ? NULL : &prd, NULL);
  free(nva);
  return rv;
}

EXPORT(h2_submit_response) int32_t h2_submit_response(h2_t *h, int32_t id, uint8_t *contents, size_t length, size_t count, int32_t empty) {
  nghttp2_nv *nva = headers(contents, length, &count);
  nghttp2_data_provider prd = provider();
  int32_t rv = nghttp2_submit_response(h->session, id, nva, count, empty ? NULL : &prd);
  free(nva);
  return rv;
}

EXPORT(h2_submit_info) int32_t h2_submit_info(h2_t *h, int32_t id, uint8_t *contents, size_t length, size_t count) {
  nghttp2_nv *nva = headers(contents, length, &count);
  int32_t rv = nghttp2_submit_headers(h->session, NGHTTP2_FLAG_NONE, id, NULL, nva, count, NULL);
  free(nva);
  return rv;
}

/* SubmitTrailers: no trailers is an empty DATA frame with END_STREAM rather than an empty HEADERS frame. */
EXPORT(h2_submit_trailers) int32_t h2_submit_trailers(h2_t *h, int32_t id, uint8_t *contents, size_t length, size_t count) {
  if (count == 0) {
    nghttp2_data_provider prd = provider();
    return nghttp2_submit_data(h->session, NGHTTP2_FLAG_END_STREAM, id, &prd);
  }
  nghttp2_nv *nva = headers(contents, length, &count);
  int32_t rv = nghttp2_submit_trailer(h->session, id, nva, count);
  free(nva);
  return rv;
}

EXPORT(h2_submit_push_promise) int32_t h2_submit_push_promise(h2_t *h, int32_t id, uint8_t *contents, size_t length, size_t count) {
  nghttp2_nv *nva = headers(contents, length, &count);
  int32_t rv = nghttp2_submit_push_promise(h->session, NGHTTP2_FLAG_NONE, id, nva, count, NULL);
  free(nva);
  return rv;
}

EXPORT(h2_submit_priority) int32_t h2_submit_priority(h2_t *h, int32_t id, int32_t parent, int32_t weight, int32_t exclusive, int32_t silent) {
  nghttp2_priority_spec spec;
  nghttp2_priority_spec_init(&spec, parent, weight, exclusive);
  return silent ? nghttp2_session_change_stream_priority(h->session, id, &spec) : nghttp2_submit_priority(h->session, NGHTTP2_FLAG_NONE, id, &spec);
}

EXPORT(h2_submit_rst_stream) int32_t h2_submit_rst_stream(h2_t *h, int32_t id, uint32_t code) {
  return nghttp2_submit_rst_stream(h->session, NGHTTP2_FLAG_NONE, id, code);
}

EXPORT(h2_submit_settings) int32_t h2_submit_settings(h2_t *h, const nghttp2_settings_entry *entries, size_t count) {
  return nghttp2_submit_settings(h->session, NGHTTP2_FLAG_NONE, entries, count);
}

EXPORT(h2_submit_ping) int32_t h2_submit_ping(h2_t *h, const uint8_t *payload) { return nghttp2_submit_ping(h->session, NGHTTP2_FLAG_NONE, payload); }

EXPORT(h2_submit_goaway) int32_t h2_submit_goaway(h2_t *h, uint32_t code, int32_t last, const uint8_t *data, size_t len) {
  if (last <= 0) last = nghttp2_session_get_last_proc_stream_id(h->session);
  return nghttp2_submit_goaway(h->session, NGHTTP2_FLAG_NONE, last, code, data, len);
}

EXPORT(h2_terminate) int32_t h2_terminate(h2_t *h, uint32_t code) { return nghttp2_session_terminate_session(h->session, code); }

EXPORT(h2_submit_altsvc) int32_t h2_submit_altsvc(h2_t *h, int32_t id, const uint8_t *origin, size_t origin_len, const uint8_t *value, size_t value_len) {
  return nghttp2_submit_altsvc(h->session, NGHTTP2_FLAG_NONE, id, origin, origin_len, value, value_len);
}

/* Origins: `count` NUL-terminated origins; more than claimed becomes one origin of a single NUL. */
EXPORT(h2_submit_origin) int32_t h2_submit_origin(h2_t *h, uint8_t *contents, size_t length, size_t count) {
  nghttp2_origin_entry *ov = count == 0 ? NULL : malloc(count * sizeof(nghttp2_origin_entry));
  static uint8_t zero = '\0';
  size_t n = 0;
  for (uint8_t *p = contents; ov != NULL && p < contents + length; n++) {
    if (n >= count) {
      ov[0].origin = &zero;
      ov[0].origin_len = 1;
      count = 1;
      break;
    }
    ov[n].origin = p;
    ov[n].origin_len = strlen((char *)p);
    p += ov[n].origin_len + 1;
  }
  int32_t rv = nghttp2_submit_origin(h->session, NGHTTP2_FLAG_NONE, ov, count);
  free(ov);
  return rv;
}

EXPORT(h2_resume_data) int32_t h2_resume_data(h2_t *h, int32_t id) { return nghttp2_session_resume_data(h->session, id); }
EXPORT(h2_consume_connection) int32_t h2_consume_connection(h2_t *h, size_t size) { return nghttp2_session_consume_connection(h->session, size); }
EXPORT(h2_consume_stream) int32_t h2_consume_stream(h2_t *h, int32_t id, size_t size) { return nghttp2_session_consume_stream(h->session, id, size); }
EXPORT(h2_set_next_stream_id) int32_t h2_set_next_stream_id(h2_t *h, int32_t id) { return nghttp2_session_set_next_stream_id(h->session, id); }
EXPORT(h2_set_local_window_size) int32_t h2_set_local_window_size(h2_t *h, int32_t size) {
  return nghttp2_session_set_local_window_size(h->session, NGHTTP2_FLAG_NONE, 0, size);
}
EXPORT(h2_local_setting) uint32_t h2_local_setting(h2_t *h, int32_t id) { return nghttp2_session_get_local_settings(h->session, id); }
EXPORT(h2_remote_setting) uint32_t h2_remote_setting(h2_t *h, int32_t id) { return nghttp2_session_get_remote_settings(h->session, id); }
EXPORT(h2_stream_exists) int32_t h2_stream_exists(h2_t *h, int32_t id) { return nghttp2_session_find_stream(h->session, id) != NULL; }

/* Http2Session::RefreshState, into 9 doubles. */
EXPORT(h2_session_state) void h2_session_state(h2_t *h, double *out) {
  nghttp2_session *s = h->session;
  out[0] = nghttp2_session_get_effective_local_window_size(s);
  out[1] = nghttp2_session_get_effective_recv_data_length(s);
  out[2] = nghttp2_session_get_next_stream_id(s);
  out[3] = nghttp2_session_get_local_window_size(s);
  out[4] = nghttp2_session_get_last_proc_stream_id(s);
  out[5] = nghttp2_session_get_remote_window_size(s);
  out[6] = (double)nghttp2_session_get_outbound_queue_size(s);
  out[7] = (double)nghttp2_session_get_hd_deflate_dynamic_table_size(s);
  out[8] = (double)nghttp2_session_get_hd_inflate_dynamic_table_size(s);
}

/* Http2Stream::RefreshState, into 6 doubles. */
EXPORT(h2_stream_state) void h2_stream_state(h2_t *h, int32_t id, double *out) {
  nghttp2_stream *stream = nghttp2_session_find_stream(h->session, id);
  if (stream == NULL) {
    out[0] = NGHTTP2_STREAM_STATE_IDLE;
    out[1] = out[2] = out[3] = out[4] = out[5] = 0;
    return;
  }
  out[0] = nghttp2_stream_get_state(stream);
  out[1] = nghttp2_stream_get_weight(stream);
  out[2] = nghttp2_stream_get_sum_dependency_weight(stream);
  out[3] = nghttp2_session_get_stream_local_close(h->session, id);
  out[4] = nghttp2_session_get_stream_remote_close(h->session, id);
  out[5] = nghttp2_session_get_stream_local_window_size(h->session, id);
}

EXPORT(h2_pack_settings) int32_t h2_pack_settings(uint8_t *out, size_t out_len, const nghttp2_settings_entry *entries, size_t count) {
  return (int32_t)nghttp2_pack_settings_payload(out, out_len, entries, count);
}

EXPORT(h2_strerror) const char *h2_strerror(int32_t code) { return nghttp2_strerror(code); }

EXPORT(h2_is_fatal) int32_t h2_is_fatal(int32_t code) { return nghttp2_is_fatal(code); }
