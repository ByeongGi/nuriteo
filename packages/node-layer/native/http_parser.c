// The parser state of Node v26.15.1's src/node_http_parser.cc in C, over llhttp. Node's C++ Parser
// keeps header and URL slices, copies them into an 8 KB slab when they outlive one execute(), flushes
// headers to JS every 32 pairs, enforces the header size and header pair limits, buffers body spans
// up to 64 KB, and refuses data from a re-entered execute(); this file does the same and calls into
// JS (the hp_js_* imports) exactly where node_http_parser.cc calls a JS function.
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "llhttp.h"

#define MAX_FIELDS 32
#define SLAB_SIZE 8192
#define MAX_CHUNK_EXTENSIONS 16384
#define MAX_BUFFERED_BODY_SIZE (64 * 1024)

#define IMPORT(name) __attribute__((import_module("http_parser"), import_name(name)))

typedef struct hp hp_t;

/* Each returns what the JS callback returned, or a JS_* status in the table. */
IMPORT("message_begin") void hp_js_message_begin(hp_t *h);
IMPORT("headers") void hp_js_headers(hp_t *h);
IMPORT("headers_complete") int32_t hp_js_headers_complete(hp_t *h);
IMPORT("body") int32_t hp_js_body(hp_t *h, const char *at, size_t length);
IMPORT("message_complete") int32_t hp_js_message_complete(hp_t *h);

enum { JS_CALLED = 0, JS_NO_CALLBACK = 1, JS_THREW = 2 };

/* The table JS reads after each call: one u32 per slot, header pairs after the fixed slots. */
enum {
  T_JS_STATUS,
  T_COUNT,
  T_URL,
  T_URL_LEN,
  T_STATUS,
  T_STATUS_LEN,
  T_MAJOR,
  T_MINOR,
  T_METHOD,
  T_STATUS_CODE,
  T_UPGRADE,
  T_KEEP_ALIVE,
  T_FLUSHED,
  T_NREAD,
  T_PAIRS
};

typedef struct {
  const char *str;
  size_t size;
  int on_heap;
} span_t;

struct hp {
  llhttp_t parser;
  uint32_t table[T_PAIRS + 4 * MAX_FIELDS];
  char slab[SLAB_SIZE];
  size_t slab_len;
  span_t fields[MAX_FIELDS];
  span_t values[MAX_FIELDS];
  span_t url;
  span_t status;
  size_t num_fields;
  size_t num_values;
  int have_flushed;
  int got_exception;
  int is_being_freed;
  uint64_t header_nread;
  uint64_t chunk_extensions_nread;
  uint64_t max_header_size;
  /* The buffer execute() is parsing (current_buffer_data_ and current_buffer_len_). */
  const char *current_buffer_data;
  size_t current_buffer_len;
  /* Body spans not yet given to JS: in the caller's buffer, or copied into body_buf. */
  const char *pending_body;
  size_t pending_body_len;
  char *body_buf;
  size_t body_buf_len;
  /* TrackHeaderPair: pairs seen in this request's headers, and the parser object's maxHeaderPairs as
   * hp_set_max_header_pairs last set it, read once a message as Node reads the property (-1 unread). */
  size_t header_pairs;
  double max_header_pairs;
  double max_header_pairs_property;
};

static char *slab_alloc(hp_t *h, size_t size) {
  if (h->slab_len + size > SLAB_SIZE) return NULL;
  char *at = h->slab + h->slab_len;
  h->slab_len += size;
  return at;
}

static int in_slab(hp_t *h, const char *at) { return at >= h->slab && at < h->slab + SLAB_SIZE; }

static void span_reset(span_t *s) {
  if (s->on_heap) free((void *)s->str);
  s->str = NULL;
  s->size = 0;
  s->on_heap = 0;
}

/* StringPtr::Save: copy a slice of the caller's buffer before execute() returns. */
static void span_save(hp_t *h, span_t *s) {
  if (s->str == NULL || s->on_heap || in_slab(h, s->str)) return;
  char *at = slab_alloc(h, s->size);
  if (at == NULL) {
    at = malloc(s->size);
    s->on_heap = 1;
  }
  memcpy(at, s->str, s->size);
  s->str = at;
}

/* StringPtr::Update: extend in place when the next slice is contiguous, else copy. */
static void span_update(hp_t *h, span_t *s, const char *at, size_t length) {
  if (s->str == NULL) {
    s->str = at;
  } else if (s->on_heap || in_slab(h, s->str) || s->str + s->size != at) {
    size_t size = s->size + length;
    char *joined = s->on_heap ? NULL : slab_alloc(h, size);
    if (joined == NULL) {
      joined = malloc(size);
      memcpy(joined, s->str, s->size);
      memcpy(joined + s->size, at, length);
      if (s->on_heap) free((void *)s->str);
      s->on_heap = 1;
    } else {
      memcpy(joined, s->str, s->size);
      memcpy(joined + s->size, at, length);
    }
    s->str = joined;
  }
  s->size += length;
}

static void put_span(hp_t *h, int slot, const span_t *s) {
  h->table[slot] = (uint32_t)(uintptr_t)s->str;
  h->table[slot + 1] = (uint32_t)s->size;
}

/* CreateHeaders' input, plus the URL: values lose trailing OWS as ToTrimmedString does. */
static void put_headers(hp_t *h) {
  h->table[T_COUNT] = (uint32_t)h->num_values;
  for (size_t i = 0; i < h->num_values; i++) {
    span_t *value = &h->values[i];
    while (value->size > 0 && (value->str[value->size - 1] == ' ' || value->str[value->size - 1] == '\t')) value->size--;
    put_span(h, T_PAIRS + 4 * i, &h->fields[i]);
    put_span(h, T_PAIRS + 4 * i + 2, value);
  }
  put_span(h, T_URL, &h->url);
}

static void flush(hp_t *h) {
  put_headers(h);
  hp_js_headers(h);
  if (h->table[T_JS_STATUS] == JS_NO_CALLBACK) return;
  if (h->table[T_JS_STATUS] == JS_THREW) h->got_exception = 1;
  span_reset(&h->url);
  h->have_flushed = 1;
}

static int track_header(hp_t *h, size_t length) {
  h->header_nread += length;
  if (h->header_nread >= h->max_header_size) {
    llhttp_set_error_reason(&h->parser, "HPE_HEADER_OVERFLOW:Header overflow");
    return HPE_USER;
  }
  return 0;
}

static hp_t *owner(llhttp_t *p) { return (hp_t *)p; }

/* IsInCurrentBuffer: a nested execute() that stopped in the middle of a span leaves llhttp pointing
 * into that call's buffer; data callbacks only ever see the buffer being executed. */
static int in_current_buffer(hp_t *h, const char *at, size_t length) {
  const uintptr_t begin = (uintptr_t)h->current_buffer_data;
  const uintptr_t pos = (uintptr_t)at;
  return pos >= begin && pos - begin <= h->current_buffer_len && length <= h->current_buffer_len - (pos - begin);
}

#define CHECK_CURRENT_BUFFER(h, p, at, length)                                                  \
  if (!in_current_buffer(h, at, length)) {                                                      \
    llhttp_set_error_reason(p, "HPE_REENTRANT_EXECUTE:Parser re-entered in the middle of data"); \
    return HPE_USER;                                                                            \
  }

/* FlushBody: the pending body spans to JS as one buffer; 0 when the callback threw. */
static int flush_body(hp_t *h) {
  if (h->pending_body_len == 0) return 1;
  const char *data = h->body_buf_len != 0 ? h->body_buf : h->pending_body;
  size_t length = h->pending_body_len;
  h->pending_body_len = 0;
  if (h->got_exception) {
    h->body_buf_len = 0;
    return 1;
  }
  hp_js_body(h, data, length);
  h->body_buf_len = 0;
  if (h->table[T_JS_STATUS] == JS_THREW) {
    h->got_exception = 1;
    return 0;
  }
  return 1;
}

/* TrackHeaderPair: requests past maxHeaderPairs (when it is positive) overflow. */
static int track_header_pair(hp_t *h) {
  if (h->parser.type != HTTP_REQUEST) return 0;
  h->header_pairs += 2;
  if (h->max_header_pairs < 0) h->max_header_pairs = h->max_header_pairs_property > 0 ? h->max_header_pairs_property : 0;
  if (h->max_header_pairs > 0 && (double)h->header_pairs > h->max_header_pairs) {
    llhttp_set_error_reason(&h->parser, "HPE_HEADER_OVERFLOW:Header overflow");
    return HPE_USER;
  }
  return 0;
}

static int on_message_begin(llhttp_t *p) {
  hp_t *h = owner(p);
  if (h->is_being_freed) return 0;
  h->num_fields = h->num_values = 0;
  h->chunk_extensions_nread = 0;
  h->slab_len = 0;
  span_reset(&h->url);
  span_reset(&h->status);
  hp_js_message_begin(h);
  return 0;
}

static int on_url(llhttp_t *p, const char *at, size_t length) {
  hp_t *h = owner(p);
  if (h->is_being_freed) return 0;
  CHECK_CURRENT_BUFFER(h, p, at, length)
  int rv = track_header(h, length);
  if (rv != 0) return rv;
  span_update(h, &h->url, at, length);
  return 0;
}

static int on_status(llhttp_t *p, const char *at, size_t length) {
  hp_t *h = owner(p);
  if (h->is_being_freed) return 0;
  CHECK_CURRENT_BUFFER(h, p, at, length)
  int rv = track_header(h, length);
  if (rv != 0) return rv;
  span_update(h, &h->status, at, length);
  return 0;
}

static int on_header_field(llhttp_t *p, const char *at, size_t length) {
  hp_t *h = owner(p);
  if (h->is_being_freed) return 0;
  CHECK_CURRENT_BUFFER(h, p, at, length)
  int rv = track_header(h, length);
  if (rv != 0) return rv;
  if (h->num_fields == h->num_values) {
    rv = track_header_pair(h);
    if (rv != 0) return rv;
    h->num_fields++;
    if (h->num_fields == MAX_FIELDS) {
      flush(h);
      h->num_fields = 1;
      h->num_values = 0;
    }
    span_reset(&h->fields[h->num_fields - 1]);
  }
  span_update(h, &h->fields[h->num_fields - 1], at, length);
  return 0;
}

static int on_header_value(llhttp_t *p, const char *at, size_t length) {
  hp_t *h = owner(p);
  if (h->is_being_freed) return 0;
  CHECK_CURRENT_BUFFER(h, p, at, length)
  int rv = track_header(h, length);
  if (rv != 0) return rv;
  if (h->num_values != h->num_fields) {
    h->num_values++;
    span_reset(&h->values[h->num_values - 1]);
  }
  span_update(h, &h->values[h->num_values - 1], at, length);
  return 0;
}

static int on_headers_complete(llhttp_t *p) {
  hp_t *h = owner(p);
  if (h->is_being_freed) return 0;
  h->header_nread = 0;
  int slow = h->have_flushed;
  put_headers(h);
  put_span(h, T_STATUS, &h->status);
  h->table[T_FLUSHED] = (uint32_t)slow;
  h->table[T_MAJOR] = p->http_major;
  h->table[T_MINOR] = p->http_minor;
  h->table[T_METHOD] = p->method;
  h->table[T_STATUS_CODE] = p->status_code;
  h->table[T_UPGRADE] = p->upgrade;
  h->table[T_KEEP_ALIVE] = (uint32_t)llhttp_should_keep_alive(p);
  int32_t result = hp_js_headers_complete(h);
  if (h->table[T_JS_STATUS] == JS_NO_CALLBACK) return 0;
  if (slow) {
    span_reset(&h->url);
    h->have_flushed = 1;
  }
  h->num_fields = h->num_values = 0;
  h->header_pairs = 0;
  h->max_header_pairs = -1;
  if (h->table[T_JS_STATUS] == JS_THREW) {
    h->got_exception = 1;
    return -1;
  }
  return result;
}

static int on_body(llhttp_t *p, const char *at, size_t length) {
  hp_t *h = owner(p);
  if (h->is_being_freed) return 0;
  CHECK_CURRENT_BUFFER(h, p, at, length)
  if (length == 0) return 0;
  if (h->pending_body_len + length > MAX_BUFFERED_BODY_SIZE && !flush_body(h)) {
    llhttp_set_error_reason(p, "HPE_JS_EXCEPTION:JS Exception");
    return HPE_USER;
  }
  if (h->pending_body_len == 0) {
    h->pending_body = at;
  } else {
    if (h->body_buf_len == 0) {
      if (h->body_buf == NULL) h->body_buf = malloc(MAX_BUFFERED_BODY_SIZE);
      memcpy(h->body_buf, h->pending_body, h->pending_body_len);
      h->body_buf_len = h->pending_body_len;
    }
    memcpy(h->body_buf + h->body_buf_len, at, length);
    h->body_buf_len += length;
  }
  h->pending_body_len += length;
  return 0;
}

static int on_message_complete(llhttp_t *p) {
  hp_t *h = owner(p);
  if (h->is_being_freed) return 0;
  if (!flush_body(h)) return -1;
  if (h->num_fields) flush(h);
  h->header_pairs = 0;
  hp_js_message_complete(h);
  if (h->table[T_JS_STATUS] == JS_THREW) {
    h->got_exception = 1;
    return -1;
  }
  return 0;
}

static int on_chunk_extension(llhttp_t *p, const char *at, size_t length) {
  hp_t *h = owner(p);
  if (h->is_being_freed) return 0;
  CHECK_CURRENT_BUFFER(h, p, at, length)
  h->chunk_extensions_nread += length;
  if (h->chunk_extensions_nread > MAX_CHUNK_EXTENSIONS) {
    llhttp_set_error_reason(p, "HPE_CHUNK_EXTENSIONS_OVERFLOW:Chunk extensions overflow");
    return HPE_USER;
  }
  return 0;
}

static int on_chunk_header(llhttp_t *p) {
  hp_t *h = owner(p);
  if (h->is_being_freed) return 0;
  h->header_nread = 0;
  h->chunk_extensions_nread = 0;
  return 0;
}

static int on_chunk_complete(llhttp_t *p) {
  hp_t *h = owner(p);
  if (h->is_being_freed) return 0;
  h->header_nread = 0;
  return 0;
}

static const llhttp_settings_t settings = {
    .on_message_begin = on_message_begin,
    .on_url = on_url,
    .on_status = on_status,
    .on_header_field = on_header_field,
    .on_header_value = on_header_value,
    .on_chunk_extension_name = on_chunk_extension,
    .on_chunk_extension_value = on_chunk_extension,
    .on_headers_complete = on_headers_complete,
    .on_body = on_body,
    .on_message_complete = on_message_complete,
    .on_chunk_header = on_chunk_header,
    .on_chunk_complete = on_chunk_complete,
};

hp_t *hp_create(void) { return calloc(1, sizeof(hp_t)); }

uint32_t *hp_table(hp_t *h) { return h->table; }

static void reset_spans(hp_t *h) {
  for (size_t i = 0; i < MAX_FIELDS; i++) {
    span_reset(&h->fields[i]);
    span_reset(&h->values[i]);
  }
  span_reset(&h->url);
  span_reset(&h->status);
}

void hp_destroy(hp_t *h) {
  reset_spans(h);
  free(h->body_buf);
  free(h);
}

/** The parser object's maxHeaderPairs, which TrackHeaderPair reads; 0 or less for no limit. */
void hp_set_max_header_pairs(hp_t *h, double value) { h->max_header_pairs_property = value; }

static const struct {
  uint32_t flag;
  void (*set)(llhttp_t *, int);
} LENIENT[] = {
    {1 << 0, llhttp_set_lenient_headers},
    {1 << 1, llhttp_set_lenient_chunked_length},
    {1 << 2, llhttp_set_lenient_keep_alive},
    {1 << 3, llhttp_set_lenient_transfer_encoding},
    {1 << 4, llhttp_set_lenient_version},
    {1 << 5, llhttp_set_lenient_data_after_close},
    {1 << 6, llhttp_set_lenient_optional_lf_after_cr},
    {1 << 7, llhttp_set_lenient_optional_crlf_after_chunk},
    {1 << 8, llhttp_set_lenient_optional_cr_before_lf},
    {1 << 9, llhttp_set_lenient_spaces_after_chunk_size},
    {1 << 10, llhttp_set_lenient_header_value_relaxed},
};

void hp_init(hp_t *h, int32_t type, double max_header_size, uint32_t lenient) {
  llhttp_init(&h->parser, (llhttp_type_t)type, &settings);
  for (size_t i = 0; i < sizeof(LENIENT) / sizeof(LENIENT[0]); i++) {
    if (lenient & LENIENT[i].flag) LENIENT[i].set(&h->parser, 1);
  }
  h->header_nread = 0;
  span_reset(&h->url);
  span_reset(&h->status);
  h->num_fields = h->num_values = 0;
  h->have_flushed = 0;
  h->got_exception = 0;
  h->is_being_freed = 0;
  h->max_header_size = (uint64_t)max_header_size;
  h->header_pairs = 0;
  h->max_header_pairs = -1;
}

/* Parser::Execute up to building the JS result: llhttp's errno, with bytes read in T_NREAD. */
int32_t hp_execute(hp_t *h, const char *data, size_t length) {
  // A callback can run JS that executes the parser again; the caller's buffer is restored after.
  const char *const outer_data = h->current_buffer_data;
  const size_t outer_len = h->current_buffer_len;
  h->current_buffer_data = data;
  h->current_buffer_len = length;
  h->got_exception = 0;
  llhttp_errno_t err;
  if (data == NULL) {
    err = llhttp_finish(&h->parser);
  } else {
    err = llhttp_execute(&h->parser, data, length);
    span_save(h, &h->url);
    span_save(h, &h->status);
    for (size_t i = 0; i < h->num_fields; i++) span_save(h, &h->fields[i]);
    for (size_t i = 0; i < h->num_values; i++) span_save(h, &h->values[i]);
  }
  // Deliver buffered body spans while `data` is still alive.
  flush_body(h);
  size_t nread = length;
  if (err != HPE_OK) {
    nread = (size_t)(llhttp_get_error_pos(&h->parser) - data);
    if (err == HPE_PAUSED_UPGRADE) {
      err = HPE_OK;
      llhttp_resume_after_upgrade(&h->parser);
    }
  }
  h->table[T_NREAD] = (uint32_t)nread;
  h->table[T_UPGRADE] = h->parser.upgrade;
  h->current_buffer_data = outer_data;
  h->current_buffer_len = outer_len;
  return h->got_exception ? -1 : (int32_t)err;
}

const char *hp_errno_name(int32_t err) { return llhttp_errno_name((llhttp_errno_t)err); }

const char *hp_error_reason(hp_t *h) { return llhttp_get_error_reason(&h->parser); }

void hp_pause(hp_t *h) { llhttp_pause(&h->parser); }

void hp_resume(hp_t *h) { llhttp_resume(&h->parser); }

void hp_remove(hp_t *h) { h->is_being_freed = 1; }

/* HTTP_METHOD_MAP and HTTP_ALL_METHOD_MAP as NUL-separated names; Node's binding builds its arrays from these. */
#define NAME(num, name, string) #string "\0"
static const char METHODS[] = HTTP_METHOD_MAP(NAME);
static const char ALL_METHODS[] = HTTP_ALL_METHOD_MAP(NAME);
#undef NAME

const char *hp_methods(void) { return METHODS; }
uint32_t hp_methods_len(void) { return sizeof(METHODS) - 1; }
const char *hp_all_methods(void) { return ALL_METHODS; }
uint32_t hp_all_methods_len(void) { return sizeof(ALL_METHODS) - 1; }
