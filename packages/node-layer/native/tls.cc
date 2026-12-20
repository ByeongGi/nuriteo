// src/crypto/crypto_context.cc (SecureContext and the root store) and the OpenSSL half of
// src/crypto/crypto_tls.cc (TLSWrap) below V8, for src/bindings/tls-*.ts. The TLS state machine
// (Cycle, ClearIn, ClearOut, EncOut, DoWrite) is TLSWrap's own code in the binding; this file owns
// the SSL, its two memory BIOs, and OpenSSL's callbacks, which reach the binding through the `tls`
// imports with the id the binding gave the connection.
#include <algorithm>
#include <climits>
#include <cstring>
#include <string>
#include <vector>

#include <openssl/engine.h>
#include <openssl/pkcs12.h>
#include <openssl/ssl.h>
#include <openssl/x509v3.h>

#include "glue.h"

using glue::KeyData;
using ncrypto::BignumPointer;
using ncrypto::BIOPointer;
using ncrypto::ClearErrorOnReturn;
using ncrypto::DataPointer;
using ncrypto::DHPointer;
using ncrypto::EVPKeyPointer;
using ncrypto::MarkPopErrorOnReturn;
using ncrypto::SSLCtxPointer;
using ncrypto::SSLPointer;
using ncrypto::SSLSessionPointer;
using ncrypto::StackOfX509;
using ncrypto::X509Pointer;
using ncrypto::X509View;

#define IMPORT(name) extern "C" __attribute__((import_module("tls"), import_name(#name)))

/** The binding's halves of OpenSSL's callbacks (src/bindings/tls-native.ts), by connection id. */
IMPORT(info) void tls_import_info(int id, int start, int done);
IMPORT(new_session) int tls_import_new_session(int id, const unsigned char* session_id, int id_len, const unsigned char* session, int len);
IMPORT(cert_cb) int tls_import_cert_cb(int id);
IMPORT(alpn_select) int tls_import_alpn_select(int id, const unsigned char* in, int len);
IMPORT(keylog) void tls_import_keylog(int id, const char* line, int len);
IMPORT(sni) int tls_import_sni(int id, const char* servername, int len);
IMPORT(ocsp) int tls_import_ocsp(int id, const unsigned char* response, int len);
IMPORT(psk) int tls_import_psk(int id, int server, const char* identity_or_hint, int max_psk, int max_identity, unsigned char* psk, char* identity);
IMPORT(ticket_key) int tls_import_ticket_key(int ctx_id, unsigned char* name, unsigned char* iv, int enc, unsigned char* hmac_out, unsigned char* aes_out);

namespace {

constexpr int kMaxSupportedVersion = TLS1_3_VERSION;
constexpr int kMaxSessionSize = 10 * 1024;

int PasswordCallback(char* buf, int size, int, void* u) {
  const std::string* passphrase = static_cast<const std::string*>(u);
  if (passphrase == nullptr) return -1;
  if (static_cast<size_t>(size) < passphrase->size()) return -1;
  memcpy(buf, passphrase->data(), passphrase->size());
  return static_cast<int>(passphrase->size());
}

int NoPasswordCallback(char*, int, int, void*) { return 0; }

BIOPointer LoadBIO(const char* data, size_t len) {
  auto bio = BIOPointer::NewSecMem();
  if (!bio) return {};
  if (len > INT_MAX) return {};
  int written = BIOPointer::Write(&bio, std::string_view(data, len));
  if (written < 0 || static_cast<size_t>(written) != len) return {};
  return bio;
}

// --- The root store ------------------------------------------------------------------------------

// node_root_certs.h holds its list only for Node's own internals.
#define NODE_WANT_INTERNALS 1
const char* const kRootCerts[] = {
#include "node_root_certs.h"
};
#undef NODE_WANT_INTERNALS
static_assert(sizeof(kRootCerts) / sizeof(kRootCerts[0]) > 100, "node_root_certs.h compiled to no certificates");

/** The store NewRootCertStore builds: X509_STORE_new plus the certificates the binding adds. */
X509_STORE* g_root_store = nullptr;
/** NewRootCertStore's sources, kept to make a fresh store for a context that adds its own CAs. */
std::vector<X509*> g_root_sources;

X509_STORE* NewRootCertStore() {
  X509_STORE* store = X509_STORE_new();
  for (X509* cert : g_root_sources) X509_STORE_add_cert(store, cert);
  return store;
}

X509_STORE* GetOrCreateRootCertStore() {
  if (g_root_store == nullptr) g_root_store = NewRootCertStore();
  return g_root_store;
}

// --- SecureContext --------------------------------------------------------------------------------

struct SecureCtx {
  SSLCtxPointer ctx;
  X509Pointer cert;
  X509Pointer issuer;
  X509_STORE* own_cert_store_cache = nullptr;
  int id = 0;
  bool ticket_key_callback = false;
  unsigned char ticket_key_name[16];
  unsigned char ticket_key_hmac[16];
  unsigned char ticket_key_aes[16];
  /** has_own_ca_ and has_own_crl_, which UseSecureContext reads. */
  bool has_own_ca = false;
  bool has_own_crl = false;
  /** SetCertificateCompression's preferences and pre-compressed certificates, for SNI switches. */
  int cert_comp_prefs[TLSEXT_comp_cert_limit] = {};
  size_t cert_comp_prefs_len = 0;
  struct CompressedCertData {
    int algorithm;
    std::vector<unsigned char> data;
    size_t orig_length;
  };
  std::vector<CompressedCertData> compressed_certs;

  void Reset() {
    ctx.reset();
    cert.reset();
    issuer.reset();
    own_cert_store_cache = nullptr;
    has_own_ca = false;
    has_own_crl = false;
  }

  X509_STORE* GetCertStoreOwnedByThisSecureContext() {
    if (own_cert_store_cache != nullptr) return own_cert_store_cache;
    X509_STORE* cert_store = SSL_CTX_get_cert_store(ctx.get());
    if (cert_store == GetOrCreateRootCertStore()) {
      cert_store = NewRootCertStore();
      SSL_CTX_set_cert_store(ctx.get(), cert_store);
    }
    return own_cert_store_cache = cert_store;
  }
};

int SSL_CTX_use_certificate_chain(SSL_CTX* ctx, X509Pointer&& x, STACK_OF(X509) * extra_certs, X509Pointer* cert, X509Pointer* issuer_) {
  X509* issuer = nullptr;
  int ret = SSL_CTX_use_certificate(ctx, x.get());
  if (ret) {
    SSL_CTX_clear_extra_chain_certs(ctx);
    for (int i = 0; i < sk_X509_num(extra_certs); i++) {
      X509* ca = sk_X509_value(extra_certs, i);
      if (!SSL_CTX_add1_chain_cert(ctx, ca)) {
        ret = 0;
        issuer = nullptr;
        break;
      }
      if (issuer != nullptr || X509_check_issued(ca, x.get()) != X509_V_OK) continue;
      issuer = ca;
    }
  }
  if (ret) {
    if (issuer == nullptr) {
      *issuer_ = X509Pointer::IssuerFrom(ctx, x.view());
    } else {
      issuer_->reset(X509_dup(issuer));
      if (!*issuer_) ret = 0;
    }
  }
  if (ret && x != nullptr) {
    cert->reset(X509_dup(x.get()));
    if (!*cert) ret = 0;
  }
  return ret;
}

int SSL_CTX_use_certificate_chain(SSL_CTX* ctx, BIOPointer&& in, X509Pointer* cert, X509Pointer* issuer) {
  ERR_clear_error();
  X509Pointer x(PEM_read_bio_X509_AUX(in.get(), nullptr, NoPasswordCallback, nullptr));
  if (!x) return 0;
  StackOfX509 extra_certs(sk_X509_new_null());
  if (!extra_certs) return 0;
  while (X509Pointer extra{PEM_read_bio_X509(in.get(), nullptr, NoPasswordCallback, nullptr)}) {
    if (sk_X509_push(extra_certs.get(), extra.get())) {
      extra.release();
      continue;
    }
    return 0;
  }
  unsigned long err = ERR_peek_last_error();
  if (ERR_GET_LIB(err) == ERR_LIB_PEM && ERR_GET_REASON(err) == PEM_R_NO_START_LINE) {
    ERR_clear_error();
  } else {
    return 0;
  }
  return SSL_CTX_use_certificate_chain(ctx, std::move(x), extra_certs.get(), cert, issuer);
}

int TicketCompatibilityCallback(SSL* ssl, unsigned char* name, unsigned char* iv, EVP_CIPHER_CTX* ectx, HMAC_CTX* hctx, int enc) {
  SecureCtx* sc = static_cast<SecureCtx*>(SSL_CTX_get_app_data(SSL_get_SSL_CTX(ssl)));
  if (enc) {
    memcpy(name, sc->ticket_key_name, sizeof(sc->ticket_key_name));
    if (!ncrypto::CSPRNG(iv, 16) || EVP_EncryptInit_ex(ectx, EVP_aes_128_cbc(), nullptr, sc->ticket_key_aes, iv) <= 0 ||
        HMAC_Init_ex(hctx, sc->ticket_key_hmac, sizeof(sc->ticket_key_hmac), EVP_sha256(), nullptr) <= 0) {
      return -1;
    }
    return 1;
  }
  if (memcmp(name, sc->ticket_key_name, sizeof(sc->ticket_key_name)) != 0) return 0;
  if (EVP_DecryptInit_ex(ectx, EVP_aes_128_cbc(), nullptr, sc->ticket_key_aes, iv) <= 0 ||
      HMAC_Init_ex(hctx, sc->ticket_key_hmac, sizeof(sc->ticket_key_hmac), EVP_sha256(), nullptr) <= 0) {
    return -1;
  }
  return 1;
}

/** SecureContext::TicketKeyCallback: the binding calls ticketKeyCallback and fills the keys. */
int TicketKeyCallback(SSL* ssl, unsigned char* name, unsigned char* iv, EVP_CIPHER_CTX* ectx, HMAC_CTX* hctx, int enc) {
  SecureCtx* sc = static_cast<SecureCtx*>(SSL_CTX_get_app_data(SSL_get_SSL_CTX(ssl)));
  unsigned char hmac[16];
  unsigned char aes[16];
  int r = tls_import_ticket_key(sc->id, name, iv, enc, hmac, aes);
  if (r < 0) return r;
  HMAC_Init_ex(hctx, hmac, sizeof(hmac), EVP_sha256(), nullptr);
  if (enc) EVP_EncryptInit_ex(ectx, EVP_aes_128_cbc(), nullptr, aes, iv);
  else EVP_DecryptInit_ex(ectx, EVP_aes_128_cbc(), nullptr, aes, iv);
  return r;
}

// --- TLSWrap --------------------------------------------------------------------------------------

struct Tls {
  SSLPointer ssl;
  BIO* enc_in = nullptr;
  BIO* enc_out = nullptr;
  int id = 0;
  bool is_server = false;
  bool alpn_callback_enabled = false;
  std::vector<unsigned char> alpn_protos;
  SSLSessionPointer next_sess;
  /** The error ClearOut, ClearIn, and DoWrite saw last, as GetBIOError and Decorate report it. */
  std::string error_message;
  std::string error_library;
  std::string error_function;
  std::string error_reason;
  bool error_has_details = false;
  BIOPointer bio_trace;
};

Tls* TlsOf(const SSL* ssl) { return static_cast<Tls*>(SSL_get_app_data(ssl)); }

int VerifyCallback(int, X509_STORE_CTX*) { return 1; }

SSL_SESSION* GetSessionCallback(SSL* s, const unsigned char*, int, int* copy) {
  *copy = 0;
  return TlsOf(s)->next_sess.release();
}

void KeylogCallback(const SSL* s, const char* line) {
  Tls* w = TlsOf(s);
  tls_import_keylog(w->id, line, static_cast<int>(strlen(line)));
}

int NewSessionCallback(SSL* s, SSL_SESSION* sess) {
  Tls* w = TlsOf(s);
  int size = i2d_SSL_SESSION(sess, nullptr);
  if (size > kMaxSessionSize) return 0;
  std::vector<unsigned char> data(size > 0 ? size : 0);
  unsigned char* p = data.data();
  i2d_SSL_SESSION(sess, &p);
  unsigned int id_length;
  const unsigned char* id_data = SSL_SESSION_get_id(sess, &id_length);
  tls_import_new_session(w->id, id_data, static_cast<int>(id_length), data.data(), size);
  return 0;
}

int SSLCertCallback(SSL* s, void*) { return tls_import_cert_cb(TlsOf(s)->id); }

int SelectALPNCallback(SSL* s, const unsigned char** out, unsigned char* outlen, const unsigned char* in, unsigned int inlen, void*) {
  Tls* w = TlsOf(s);
  if (w->alpn_callback_enabled) {
    int offset = tls_import_alpn_select(w->id, in, static_cast<int>(inlen));
    if (offset < 0) return SSL_TLSEXT_ERR_ALERT_FATAL;
    *outlen = *(in + offset);
    *out = in + offset + 1;
    return SSL_TLSEXT_ERR_OK;
  }
  const std::vector<unsigned char>& alpn_protos = w->alpn_protos;
  if (alpn_protos.empty()) return SSL_TLSEXT_ERR_NOACK;
  int status = SSL_select_next_proto(const_cast<unsigned char**>(out), outlen, alpn_protos.data(), alpn_protos.size(), in, inlen);
  return status == OPENSSL_NPN_NEGOTIATED ? SSL_TLSEXT_ERR_OK : SSL_TLSEXT_ERR_ALERT_FATAL;
}

/** TLSExtStatusCallback: a client hands the stapled response over; a server staples what the binding set. */
int TLSExtStatusCallback(SSL* s, void*) {
  Tls* w = TlsOf(s);
  if (!w->is_server) {
    const unsigned char* resp;
    int len = SSL_get_tlsext_status_ocsp_resp(s, &resp);
    tls_import_ocsp(w->id, resp, resp == nullptr ? -1 : len);
    return 1;
  }
  return tls_import_ocsp(w->id, nullptr, -1) == 1 ? SSL_TLSEXT_ERR_OK : SSL_TLSEXT_ERR_NOACK;
}

void SSLInfoCallback(const SSL* ssl, int where, int) {
  if (!(where & (SSL_CB_HANDSHAKE_START | SSL_CB_HANDSHAKE_DONE))) return;
  Tls* w = TlsOf(ssl);
  const bool start = (where & SSL_CB_HANDSHAKE_START) != 0;
  const bool done = (where & SSL_CB_HANDSHAKE_DONE) != 0 && !SSL_renegotiate_pending(const_cast<SSL*>(ssl));
  tls_import_info(w->id, start ? 1 : 0, done ? 1 : 0);
}

int SelectSNIContextCallback(SSL* s, int*, void*) {
  Tls* w = TlsOf(s);
  auto servername = SSLPointer::GetServerName(s);
  if (!servername.has_value()) return SSL_TLSEXT_ERR_NOACK;
  int result = tls_import_sni(w->id, servername->data(), static_cast<int>(servername->size()));
  return result == 1 ? SSL_TLSEXT_ERR_OK : SSL_TLSEXT_ERR_NOACK;
}

unsigned int PskServerCallback(SSL* s, const char* identity, unsigned char* psk, unsigned int max_psk_len) {
  int len = tls_import_psk(TlsOf(s)->id, 1, identity, static_cast<int>(max_psk_len), 0, psk, nullptr);
  return len < 0 ? 0 : static_cast<unsigned int>(len);
}

unsigned int PskClientCallback(SSL* s, const char* hint, char* identity, unsigned int max_identity_len, unsigned char* psk, unsigned int max_psk_len) {
  int len = tls_import_psk(TlsOf(s)->id, 0, hint, static_cast<int>(max_psk_len), static_cast<int>(max_identity_len), psk, identity);
  return len < 0 ? 0 : static_cast<unsigned int>(len);
}

void ConfigureSecureContext(SecureCtx* sc) { sc->ctx.setStatusCallback(TLSExtStatusCallback); }

std::string GetBIOError() {
  std::string ret;
  ERR_print_errors_cb(
      [](const char* str, size_t len, void* opaque) {
        static_cast<std::string*>(opaque)->assign(str, len);
        return 0;
      },
      static_cast<void*>(&ret));
  return ret;
}

/** ClearOut's error object: GetBIOError's text and ERR_peek_error's library, function, and reason. */
void RecordSSLError(Tls* w) {
  unsigned long ssl_err = ERR_peek_error();
  const char* ls = ERR_lib_error_string(ssl_err);
  const char* fs = ERR_func_error_string(ssl_err);
  const char* rs = ERR_reason_error_string(ssl_err);
  w->error_message = GetBIOError();
  w->error_library = ls == nullptr ? "" : ls;
  w->error_function = fs == nullptr ? "" : fs;
  w->error_reason = rs == nullptr ? "" : rs;
  w->error_has_details = rs != nullptr;
}

int SetCACerts(Tls* w, SecureCtx* sc) {
  int err = SSL_set1_verify_cert_store(w->ssl.get(), SSL_CTX_get_cert_store(sc->ctx.get()));
  if (err != 1) return err;
  STACK_OF(X509_NAME)* list = SSL_dup_CA_list(SSL_CTX_get_client_CA_list(sc->ctx.get()));
  SSL_set_client_CA_list(w->ssl.get(), list);
  return 1;
}

/**
 * TLSWrap::UseSecureContext: a context without a certificate keeps the current one; its own `ca`
 * still replaces the trust store. A context with none of certificate, `ca`, or `crl` changes
 * nothing, or fails when `require_credentials`. A `crl`-only context's store (the root store's
 * copy with the CRLs) replaces the trust store here, where Node adds the CRLs to the current one.
 */
bool UseSecureContext(Tls* w, SecureCtx* sc, bool require_credentials) {
  const bool has_cert = SSL_CTX_get0_certificate(sc->ctx.get()) != nullptr;
  if (!has_cert && !sc->has_own_ca && !sc->has_own_crl) return !require_credentials;
  if (has_cert && !w->ssl.setSniContext(sc->ctx)) return false;
  return SetCACerts(w, sc) == 1;
}

/** CertCbDone: setSniContext does not carry pre-compressed certificates, so the connection gets the context's. */
void ApplyCertCompression(Tls* w, SecureCtx* sc) {
  if (sc->cert_comp_prefs_len == 0) return;
  SSL_set1_cert_comp_preference(w->ssl.get(), sc->cert_comp_prefs, sc->cert_comp_prefs_len);
  for (const auto& cc : sc->compressed_certs) {
    SSL_set1_compressed_cert(w->ssl.get(), cc.algorithm, const_cast<unsigned char*>(cc.data.data()), cc.data.size(), cc.orig_length);
  }
}

}  // namespace

// --- Root store exports ---------------------------------------------------------------------------

EXPORT(oc_root_cert_count) size_t oc_root_cert_count() { return sizeof(kRootCerts) / sizeof(kRootCerts[0]); }
EXPORT(oc_root_cert) const char* oc_root_cert(size_t i) { return kRootCerts[i]; }

/**
 * NewRootCertStore's sources, set once by the binding before the first store: the bundled
 * certificates when `bundled`, then any added with oc_root_add_pem. Clears an existing store,
 * as ResetRootCertStore does.
 */
EXPORT(oc_root_reset) void oc_root_reset(int bundled) {
  for (X509* cert : g_root_sources) X509_free(cert);
  g_root_sources.clear();
  if (g_root_store != nullptr) X509_STORE_free(g_root_store);
  g_root_store = nullptr;
  if (!bundled) return;
  for (const char* pem : kRootCerts) {
    BIOPointer bio(BIO_new_mem_buf(pem, static_cast<int>(strlen(pem))));
    X509* x509 = PEM_read_bio_X509(bio.get(), nullptr, NoPasswordCallback, nullptr);
    if (x509 != nullptr) g_root_sources.push_back(x509);
  }
}

/**
 * LoadCertsFromBIO into the root store's sources: 0, or the OpenSSL error that stopped the read
 * (the certificates read before it stay, as Node keeps them).
 */
EXPORT(oc_root_add_pem) uint32_t oc_root_add_pem(const char* data, size_t len) {
  MarkPopErrorOnReturn mark_pop_error_on_return;
  BIOPointer bio(BIO_new_mem_buf(data, static_cast<int>(len)));
  while (X509* x509 = PEM_read_bio_X509(bio.get(), nullptr, NoPasswordCallback, nullptr)) g_root_sources.push_back(x509);
  unsigned long err = ERR_peek_last_error();
  if (ERR_GET_LIB(err) == ERR_LIB_PEM && ERR_GET_REASON(err) == PEM_R_NO_START_LINE) return 0;
  return static_cast<uint32_t>(err);
}

/** Parses PEM certificates for ResetRootCertStore: their DER, each u32-length-prefixed, in oc_out; 0 after recording the error. */
EXPORT(oc_pem_certs) int oc_pem_certs(const char* data, size_t len) {
  ClearErrorOnReturn clear_error_on_return;
  auto bio = LoadBIO(data, len);
  if (!bio) {
    glue::ThrowCrypto(ERR_get_error(), "Failed to load certificate data");
    return 0;
  }
  std::string out;
  {
    MarkPopErrorOnReturn mark_pop_error_on_return;
    while (X509Pointer x509{PEM_read_bio_X509(bio.get(), nullptr, NoPasswordCallback, nullptr)}) {
      int size = i2d_X509(x509.get(), nullptr);
      std::string der(size, '\0');
      unsigned char* p = reinterpret_cast<unsigned char*>(der.data());
      i2d_X509(x509.get(), &p);
      for (int i = 0; i < 4; i++) out.push_back(static_cast<char>((static_cast<uint32_t>(size) >> (8 * i)) & 0xff));
      out += der;
    }
    unsigned long err = ERR_peek_last_error();
    if (!(ERR_GET_LIB(err) == ERR_LIB_PEM && ERR_GET_REASON(err) == PEM_R_NO_START_LINE)) {
      glue::ThrowCrypto(static_cast<uint32_t>(err), "Failed to parse certificate");
      return 0;
    }
  }
  glue::SetOut(out);
  return 1;
}

/** A certificate as X509sToArrayOfStrings writes it: PEM. */
EXPORT(oc_der_to_pem) int oc_der_to_pem(const unsigned char* der, size_t len) {
  const unsigned char* p = der;
  X509Pointer x509(d2i_X509(nullptr, &p, static_cast<long>(len)));
  if (!x509) return 0;
  auto bio = x509.view().toPEM();
  BUF_MEM* mem = bio ? static_cast<BUF_MEM*>(bio) : nullptr;
  if (mem == nullptr) return 0;
  glue::SetOut(mem->data, mem->length);
  return 1;
}

/** ResetRootCertStore's set: the sources become exactly these DER certificates, duplicates (X509_cmp) once. */
EXPORT(oc_root_set_der) void oc_root_set_der(const unsigned char* data, size_t len) {
  oc_root_reset(0);
  for (size_t at = 0; at + 4 <= len;) {
    uint32_t size = data[at] | (data[at + 1] << 8) | (data[at + 2] << 16) | (static_cast<uint32_t>(data[at + 3]) << 24);
    at += 4;
    const unsigned char* p = data + at;
    X509* x509 = d2i_X509(nullptr, &p, size);
    at += size;
    if (x509 == nullptr) continue;
    bool duplicate = false;
    for (X509* other : g_root_sources) duplicate = duplicate || X509_cmp(other, x509) == 0;
    if (duplicate) X509_free(x509);
    else g_root_sources.push_back(x509);
  }
  // std::set<X509*, X509Less> iterates in X509_cmp order; getUserRootCertificates lists them so.
  std::sort(g_root_sources.begin(), g_root_sources.end(), [](X509* a, X509* b) { return X509_cmp(a, b) < 0; });
}

/** The root store's current sources as PEM, NUL-separated, for getUserRootCertificates. */
EXPORT(oc_root_sources_pem) void oc_root_sources_pem() {
  std::string out;
  for (X509* cert : g_root_sources) {
    auto bio = X509View(cert).toPEM();
    BUF_MEM* mem = bio ? static_cast<BUF_MEM*>(bio) : nullptr;
    if (mem != nullptr) out.append(mem->data, mem->length);
    out.push_back('\0');
  }
  glue::SetOut(out);
}

// --- SecureContext exports -------------------------------------------------------------------------

EXPORT(oc_sc_new) SecureCtx* oc_sc_new(int id) {
  auto* sc = new SecureCtx();
  sc->id = id;
  return sc;
}

EXPORT(oc_sc_free) void oc_sc_free(SecureCtx* sc) { delete sc; }

/**
 * Init: `method` is the secureProtocol name or null. 1, or 0 after recording the error
 * (ERR_TLS_INVALID_PROTOCOL_METHOD by name, or the OpenSSL one).
 */
EXPORT(oc_sc_init) int oc_sc_init(SecureCtx* sc, const char* method_name, int min_version, int max_version) {
  const SSL_METHOD* method = TLS_method();
  if (max_version == 0) max_version = kMaxSupportedVersion;
  if (method_name != nullptr) {
    std::string sslmethod(method_name);
    if (sslmethod == "SSLv2_method" || sslmethod == "SSLv2_server_method" || sslmethod == "SSLv2_client_method") {
      glue::ThrowNode("ERR_TLS_INVALID_PROTOCOL_METHOD", "SSLv2 methods disabled");
      return 0;
    } else if (sslmethod == "SSLv3_method" || sslmethod == "SSLv3_server_method" || sslmethod == "SSLv3_client_method") {
      glue::ThrowNode("ERR_TLS_INVALID_PROTOCOL_METHOD", "SSLv3 methods disabled");
      return 0;
    } else if (sslmethod == "SSLv23_method") {
      max_version = TLS1_2_VERSION;
    } else if (sslmethod == "SSLv23_server_method") {
      max_version = TLS1_2_VERSION;
      method = TLS_server_method();
    } else if (sslmethod == "SSLv23_client_method") {
      max_version = TLS1_2_VERSION;
      method = TLS_client_method();
    } else if (sslmethod == "TLS_method") {
      min_version = 0;
      max_version = kMaxSupportedVersion;
    } else if (sslmethod == "TLS_server_method") {
      min_version = 0;
      max_version = kMaxSupportedVersion;
      method = TLS_server_method();
    } else if (sslmethod == "TLS_client_method") {
      min_version = 0;
      max_version = kMaxSupportedVersion;
      method = TLS_client_method();
    } else if (sslmethod == "TLSv1_method") {
      min_version = TLS1_VERSION;
      max_version = TLS1_VERSION;
    } else if (sslmethod == "TLSv1_server_method") {
      min_version = TLS1_VERSION;
      max_version = TLS1_VERSION;
      method = TLS_server_method();
    } else if (sslmethod == "TLSv1_client_method") {
      min_version = TLS1_VERSION;
      max_version = TLS1_VERSION;
      method = TLS_client_method();
    } else if (sslmethod == "TLSv1_1_method") {
      min_version = TLS1_1_VERSION;
      max_version = TLS1_1_VERSION;
    } else if (sslmethod == "TLSv1_1_server_method") {
      min_version = TLS1_1_VERSION;
      max_version = TLS1_1_VERSION;
      method = TLS_server_method();
    } else if (sslmethod == "TLSv1_1_client_method") {
      min_version = TLS1_1_VERSION;
      max_version = TLS1_1_VERSION;
      method = TLS_client_method();
    } else if (sslmethod == "TLSv1_2_method") {
      min_version = TLS1_2_VERSION;
      max_version = TLS1_2_VERSION;
    } else if (sslmethod == "TLSv1_2_server_method") {
      min_version = TLS1_2_VERSION;
      max_version = TLS1_2_VERSION;
      method = TLS_server_method();
    } else if (sslmethod == "TLSv1_2_client_method") {
      min_version = TLS1_2_VERSION;
      max_version = TLS1_2_VERSION;
      method = TLS_client_method();
    } else {
      glue::ThrowNode("ERR_TLS_INVALID_PROTOCOL_METHOD", "Unknown method: " + sslmethod);
      return 0;
    }
  }

  sc->ctx.reset(method);
  if (!sc->ctx) {
    glue::ThrowCrypto(ERR_get_error(), "SSL_CTX_new");
    return 0;
  }
  SSL_CTX_set_app_data(sc->ctx.get(), sc);
  SSL_CTX_set_options(sc->ctx.get(), SSL_OP_NO_SSLv2);
  SSL_CTX_set_options(sc->ctx.get(), SSL_OP_NO_SSLv3);
  SSL_CTX_set_options(sc->ctx.get(), SSL_OP_ALLOW_CLIENT_RENEGOTIATION);
  SSL_CTX_clear_mode(sc->ctx.get(), SSL_MODE_NO_AUTO_CHAIN);
  SSL_CTX_set_session_cache_mode(sc->ctx.get(), SSL_SESS_CACHE_CLIENT | SSL_SESS_CACHE_SERVER | SSL_SESS_CACHE_NO_INTERNAL | SSL_SESS_CACHE_NO_AUTO_CLEAR);
  SSL_CTX_set_min_proto_version(sc->ctx.get(), min_version);
  SSL_CTX_set_max_proto_version(sc->ctx.get(), max_version);
  if (!ncrypto::CSPRNG(sc->ticket_key_name, sizeof(sc->ticket_key_name)) || !ncrypto::CSPRNG(sc->ticket_key_hmac, sizeof(sc->ticket_key_hmac)) ||
      !ncrypto::CSPRNG(sc->ticket_key_aes, sizeof(sc->ticket_key_aes))) {
    glue::ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Error generating ticket keys");
    return 0;
  }
  SSL_CTX_set_tlsext_ticket_key_cb(sc->ctx.get(), TicketCompatibilityCallback);
  // OpenSSL prefers every compression algorithm it was built with; certificate compression
  // (RFC 8879) is opt-in, through setCertificateCompression.
  SSL_CTX_set1_cert_comp_preference(sc->ctx.get(), nullptr, 0);
  return 1;
}

EXPORT(oc_sc_close) void oc_sc_close(SecureCtx* sc) { sc->Reset(); }

/** SetKey: 1, or 0 after recording the error. `pass_len` < 0: no passphrase string. */
EXPORT(oc_sc_set_key) int oc_sc_set_key(SecureCtx* sc, const char* data, size_t len, const char* pass, int pass_len) {
  BIOPointer bio(LoadBIO(data, len));
  if (!bio) return 1;
  std::string passphrase = pass_len < 0 ? std::string() : std::string(pass, pass_len);
  EVPKeyPointer key(PEM_read_bio_PrivateKey(bio.get(), nullptr, PasswordCallback, &passphrase));
  if (!key) {
    glue::ThrowCrypto(ERR_get_error(), "PEM_read_bio_PrivateKey");
    return 0;
  }
  if (!SSL_CTX_use_PrivateKey(sc->ctx.get(), key.get())) {
    glue::ThrowCrypto(ERR_get_error(), "SSL_CTX_use_PrivateKey");
    return 0;
  }
  return 1;
}

/** UseKey with a KeyObject (setKey's object form in Node 24 is JS; kept for loadPKCS12-like callers). */
EXPORT(oc_sc_use_key) int oc_sc_use_key(SecureCtx* sc, const KeyData* key) {
  if (key->type != glue::kKeyTypePrivate) {
    glue::ThrowNode("ERR_CRYPTO_INVALID_KEYTYPE");
    return 0;
  }
  ClearErrorOnReturn clear_error_on_return;
  if (!SSL_CTX_use_PrivateKey(sc->ctx.get(), key->pkey.get())) {
    glue::ThrowCrypto(ERR_get_error(), "SSL_CTX_use_PrivateKey");
    return 0;
  }
  return 1;
}

EXPORT(oc_sc_set_cert) int oc_sc_set_cert(SecureCtx* sc, const char* data, size_t len) {
  ClearErrorOnReturn clear_error_on_return;
  BIOPointer bio(LoadBIO(data, len));
  if (!bio) return 1;
  sc->cert.reset();
  sc->issuer.reset();
  if (SSL_CTX_use_certificate_chain(sc->ctx.get(), std::move(bio), &sc->cert, &sc->issuer) == 0) {
    glue::ThrowCrypto(ERR_get_error(), "SSL_CTX_use_certificate_chain");
    return 0;
  }
  return 1;
}

EXPORT(oc_sc_add_ca) void oc_sc_add_ca(SecureCtx* sc, const char* data, size_t len) {
  ClearErrorOnReturn clear_error_on_return;
  BIOPointer bio(LoadBIO(data, len));
  if (!bio) return;
  while (X509Pointer x509 = X509Pointer(PEM_read_bio_X509_AUX(bio.get(), nullptr, NoPasswordCallback, nullptr))) {
    X509_STORE_add_cert(sc->GetCertStoreOwnedByThisSecureContext(), x509);
    SSL_CTX_add_client_CA(sc->ctx.get(), x509);
  }
  sc->has_own_ca = true;
}

/** UseOwnCA: an explicit empty `ca` list still makes the context's trust store its own. */
EXPORT(oc_sc_use_own_ca) void oc_sc_use_own_ca(SecureCtx* sc) { sc->has_own_ca = true; }

/**
 * SetCertificateCompression: `packed` is the count, then up to three TLSEXT_comp_cert_* ids a byte
 * each. 1, or 0 after recording the error. The binding has checked the protocol range.
 */
EXPORT(oc_sc_set_cert_compression) int oc_sc_set_cert_compression(SecureCtx* sc, uint32_t packed) {
  constexpr size_t kMaxCompAlgs = TLSEXT_comp_cert_limit - 1;
  const size_t len = packed & 0xff;
  if (len == 0 || len > kMaxCompAlgs) {
    glue::ThrowNode("ERR_INVALID_ARG_VALUE", "certificateCompression must specify fewer than " + std::to_string(kMaxCompAlgs) + " algorithms");
    return 0;
  }
  int algs[kMaxCompAlgs];
  for (size_t i = 0; i < len; i++) algs[i] = static_cast<int>((packed >> (8 * (i + 1))) & 0xff);
  if (!SSL_CTX_set1_cert_comp_preference(sc->ctx.get(), algs, len)) {
    glue::ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to set certificate compression preference");
    return 0;
  }
  // No certificate loaded, or compression that does not help, is not an error.
  SSL_CTX_compress_certs(sc->ctx.get(), 0);
  memcpy(sc->cert_comp_prefs, algs, sizeof(int) * len);
  sc->cert_comp_prefs_len = len;
  sc->compressed_certs.clear();
  for (size_t i = 0; i < len; i++) {
    unsigned char* data = nullptr;
    size_t orig_len = 0;
    const size_t comp_len = SSL_CTX_get1_compressed_cert(sc->ctx.get(), algs[i], &data, &orig_len);
    ncrypto::DataPointer comp(data, comp_len);
    if (comp_len > 0 && data != nullptr) sc->compressed_certs.push_back({algs[i], std::vector<unsigned char>(data, data + comp_len), orig_len});
  }
  ERR_clear_error();
  return 1;
}

/** GetCertificateCompressionAlgorithms: 1 zlib, 2 brotli, 4 zstd, for each BIO filter this OpenSSL has. */
EXPORT(oc_cert_comp_algorithms) int oc_cert_comp_algorithms() {
  return (BIO_f_zlib() != nullptr ? 1 : 0) | (BIO_f_brotli() != nullptr ? 2 : 0) | (BIO_f_zstd() != nullptr ? 4 : 0);
}

EXPORT(oc_sc_add_crl) int oc_sc_add_crl(SecureCtx* sc, const char* data, size_t len) {
  ClearErrorOnReturn clear_error_on_return;
  BIOPointer bio(LoadBIO(data, len));
  if (!bio) return 1;
  ncrypto::DeleteFnPtr<X509_CRL, X509_CRL_free> crl(PEM_read_bio_X509_CRL(bio.get(), nullptr, NoPasswordCallback, nullptr));
  if (!crl) {
    glue::ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to parse CRL");
    return 0;
  }
  X509_STORE* cert_store = sc->GetCertStoreOwnedByThisSecureContext();
  X509_STORE_add_crl(cert_store, crl.get());
  X509_STORE_set_flags(cert_store, X509_V_FLAG_CRL_CHECK | X509_V_FLAG_CRL_CHECK_ALL);
  sc->has_own_crl = true;
  return 1;
}

EXPORT(oc_sc_add_root_certs) void oc_sc_add_root_certs(SecureCtx* sc) {
  ClearErrorOnReturn clear_error_on_return;
  auto store = GetOrCreateRootCertStore();
  X509_STORE_up_ref(store);
  SSL_CTX_set_cert_store(sc->ctx.get(), store);
}

EXPORT(oc_sc_allow_partial_trust_chain) void oc_sc_allow_partial_trust_chain(SecureCtx* sc) {
  X509_STORE_set_flags(sc->GetCertStoreOwnedByThisSecureContext(), X509_V_FLAG_PARTIAL_CHAIN);
}

/** setCipherSuites (0), setCiphers (1), setSigalgs (2): 1, or 0 after recording the error. */
EXPORT(oc_sc_set_ciphers) int oc_sc_set_ciphers(SecureCtx* sc, int which, const char* text) {
  ClearErrorOnReturn clear_error_on_return;
  if (which == 0) {
    if (!sc->ctx.setCipherSuites(text)) {
      glue::ThrowCrypto(ERR_get_error(), "Failed to set ciphers");
      return 0;
    }
    return 1;
  }
  if (which == 1) {
    if (!SSL_CTX_set_cipher_list(sc->ctx.get(), text)) {
      unsigned long err = ERR_get_error();
      if (strlen(text) == 0 && ERR_GET_REASON(err) == SSL_R_NO_CIPHER_MATCH) return 1;
      glue::ThrowCrypto(static_cast<uint32_t>(err), "Failed to set ciphers");
      return 0;
    }
    return 1;
  }
  if (!SSL_CTX_set1_sigalgs_list(sc->ctx.get(), text)) {
    glue::ThrowCrypto(ERR_get_error());
    return 0;
  }
  return 1;
}

EXPORT(oc_sc_set_ecdh_curve) int oc_sc_set_ecdh_curve(SecureCtx* sc, const char* curve) {
  if (strcmp(curve, "auto") != 0 && !SSL_CTX_set1_curves_list(sc->ctx.get(), curve)) {
    glue::ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to set ECDH curve");
    return 0;
  }
  return 1;
}

/** SetDHParam: 1, 2 when the warning applies (under 2048 bits), 0 after recording the error. `automatic`: dhparam 'auto'. */
EXPORT(oc_sc_set_dh_param) int oc_sc_set_dh_param(SecureCtx* sc, int automatic, const char* data, size_t len) {
  ClearErrorOnReturn clear_error_on_return;
  if (automatic) {
    SSL_CTX_set_dh_auto(sc->ctx.get(), 1);
    return 1;
  }
  DHPointer dh;
  {
    BIOPointer bio(LoadBIO(data, len));
    if (!bio) return 1;
    EVPKeyPointer params(PEM_read_bio_Parameters(bio.get(), nullptr));
    if (params && params.isA(ncrypto::KeyAlgorithm::DH)) dh.reset(params.release());
  }
  if (!dh) return 1;
  const int size = dh.getPrimeBits();
  int result = 1;
  if (size < 1024) {
    glue::ThrowNode("ERR_INVALID_ARG_VALUE", "DH parameter is less than 1024 bits");
    return 0;
  } else if (size < 2048) {
    result = 2;
  }
  EVPKeyPointer dh_pkey(dh.release());
  if (!SSL_CTX_set0_tmp_dh_pkey(sc->ctx.get(), dh_pkey.get())) {
    glue::ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Error setting temp DH parameter");
    return 0;
  }
  dh_pkey.release();
  return result;
}

/** set/get min (0) and max (1) protocol versions. */
EXPORT(oc_sc_set_proto) void oc_sc_set_proto(SecureCtx* sc, int max, int version) {
  if (max) SSL_CTX_set_max_proto_version(sc->ctx.get(), version);
  else SSL_CTX_set_min_proto_version(sc->ctx.get(), version);
}

EXPORT(oc_sc_get_proto) uint32_t oc_sc_get_proto(SecureCtx* sc, int max) {
  long version = max ? SSL_CTX_get_max_proto_version(sc->ctx.get()) : SSL_CTX_get_min_proto_version(sc->ctx.get());
  return static_cast<uint32_t>(version);
}

/** SetOptions with the low and high halves of the int64 lib/ passes. */
EXPORT(oc_sc_set_options) void oc_sc_set_options(SecureCtx* sc, double value) {
  SSL_CTX_set_options(sc->ctx.get(), static_cast<uint64_t>(static_cast<int64_t>(value)));
}

/** SetSessionIdContext: 1, or 0 with ERR_print_errors' text in oc_out for the TypeError. */
EXPORT(oc_sc_set_session_id_context) int oc_sc_set_session_id_context(SecureCtx* sc, const char* text, size_t len) {
  if (SSL_CTX_set_session_id_context(sc->ctx.get(), reinterpret_cast<const unsigned char*>(text), static_cast<unsigned int>(len)) == 1) return 1;
  auto bio = BIOPointer::NewMem();
  if (!bio) {
    glue::SetOut(std::string("SSL_CTX_set_session_id_context error"));
  } else {
    ERR_print_errors(bio.get());
    BUF_MEM* mem = bio;
    glue::SetOut(mem->data, mem->length);
  }
  return 0;
}

EXPORT(oc_sc_set_session_timeout) void oc_sc_set_session_timeout(SecureCtx* sc, int timeout) { SSL_CTX_set_timeout(sc->ctx.get(), timeout); }

/**
 * LoadPKCS12: 1; 0 after recording ERR_CRYPTO_* by code; -1 with the reason string (env->ThrowError)
 * in oc_out. `pass_len` < 0: no passphrase argument.
 */
EXPORT(oc_sc_load_pkcs12) int oc_sc_load_pkcs12(SecureCtx* sc, const char* data, size_t len, const char* pass, int pass_len) {
  ClearErrorOnReturn clear_error_on_return;
  BIOPointer in(LoadBIO(data, len));
  if (!in) {
    glue::ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Unable to load PFX certificate");
    return 0;
  }
  std::vector<char> passphrase;
  if (pass_len >= 0) {
    passphrase.assign(pass, pass + pass_len);
    passphrase.push_back('\0');
  }
  sc->issuer.reset();
  sc->cert.reset();
  ncrypto::DeleteFnPtr<PKCS12, PKCS12_free> p12;
  EVPKeyPointer pkey;
  X509Pointer cert;
  StackOfX509 extra_certs;
  PKCS12* p12_ptr = nullptr;
  EVP_PKEY* pkey_ptr = nullptr;
  X509* cert_ptr = nullptr;
  STACK_OF(X509)* extra_certs_ptr = nullptr;
  bool ret = false;
  if (!d2i_PKCS12_bio(in.get(), &p12_ptr)) goto done;
  p12.reset(p12_ptr);
  if (!PKCS12_parse(p12.get(), passphrase.data(), &pkey_ptr, &cert_ptr, &extra_certs_ptr)) goto done;
  pkey.reset(pkey_ptr);
  cert.reset(cert_ptr);
  extra_certs.reset(extra_certs_ptr);
  if (!pkey) {
    glue::ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Unable to load private key from PFX data");
    return 0;
  }
  if (!cert) {
    glue::ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Unable to load certificate from PFX data");
    return 0;
  }
  if (!SSL_CTX_use_certificate_chain(sc->ctx.get(), std::move(cert), extra_certs.get(), &sc->cert, &sc->issuer)) goto done;
  if (!SSL_CTX_use_PrivateKey(sc->ctx.get(), pkey.get())) goto done;
  for (int i = 0; i < sk_X509_num(extra_certs.get()); i++) {
    X509* ca = sk_X509_value(extra_certs.get(), i);
    X509_STORE_add_cert(sc->GetCertStoreOwnedByThisSecureContext(), ca);
    SSL_CTX_add_client_CA(sc->ctx.get(), ca);
  }
  ret = true;
done:
  if (!ret) {
    unsigned long err = ERR_get_error();
    if (ERR_GET_REASON(err) == ERR_R_UNSUPPORTED) {
      glue::ThrowNode("ERR_CRYPTO_UNSUPPORTED_OPERATION", "Unsupported PKCS12 PFX data");
      return 0;
    }
    const char* str = ERR_reason_error_string(err);
    glue::SetOut(std::string(str != nullptr ? str : "Unknown error"));
    return -1;
  }
  return 1;
}

/** GetTicketKeys into oc_out (48 bytes); SetTicketKeys from 48 bytes. */
EXPORT(oc_sc_get_ticket_keys) void oc_sc_get_ticket_keys(SecureCtx* sc) {
  unsigned char keys[48];
  memcpy(keys, sc->ticket_key_name, 16);
  memcpy(keys + 16, sc->ticket_key_hmac, 16);
  memcpy(keys + 32, sc->ticket_key_aes, 16);
  glue::SetOut(keys, sizeof(keys));
}

EXPORT(oc_sc_set_ticket_keys) void oc_sc_set_ticket_keys(SecureCtx* sc, const unsigned char* keys) {
  memcpy(sc->ticket_key_name, keys, 16);
  memcpy(sc->ticket_key_hmac, keys + 16, 16);
  memcpy(sc->ticket_key_aes, keys + 32, 16);
}

EXPORT(oc_sc_enable_ticket_key_callback) void oc_sc_enable_ticket_key_callback(SecureCtx* sc) {
  SSL_CTX_set_tlsext_ticket_key_cb(sc->ctx.get(), TicketKeyCallback);
}

/** GetCertificate<primary>: 1 with the DER in oc_out, 0 for null. */
EXPORT(oc_sc_get_certificate) int oc_sc_get_certificate(SecureCtx* sc, int primary) {
  X509* cert = primary ? sc->cert.get() : sc->issuer.get();
  if (cert == nullptr) return 0;
  int size = i2d_X509(cert, nullptr);
  std::string der(size, '\0');
  unsigned char* p = reinterpret_cast<unsigned char*>(der.data());
  i2d_X509(cert, &p);
  glue::SetOut(der);
  return 1;
}

/** Whether the context presents a certificate or key of its own (a client certificate, for the fetch bridge). */
EXPORT(oc_sc_has_identity) int oc_sc_has_identity(SecureCtx* sc) {
  if (!sc->ctx) return 0;
  return SSL_CTX_get0_certificate(sc->ctx.get()) != nullptr || SSL_CTX_get0_privatekey(sc->ctx.get()) != nullptr ? 1 : 0;
}

/** CipherBase::GetSSLCiphers: names NUL-separated in oc_out; 0 after recording the error. */
EXPORT(oc_ssl_ciphers) int oc_ssl_ciphers() {
  ClearErrorOnReturn clear_error_on_return;
  auto ctx = SSLCtxPointer::New();
  if (!ctx) {
    glue::ThrowCrypto(clear_error_on_return.peekError(), "SSL_CTX_new");
    return 0;
  }
  auto ssl = SSLPointer::New(ctx);
  if (!ssl) {
    glue::ThrowCrypto(clear_error_on_return.peekError(), "SSL_new");
    return 0;
  }
  std::string out;
  ssl.getCiphers([&](const std::string_view name) {
    out.append(name);
    out.push_back('\0');
  });
  glue::SetOut(out);
  return 1;
}

// --- TLSWrap exports ------------------------------------------------------------------------------

/** TLSWrap's constructor and InitSSL: null after recording the error. */
EXPORT(oc_tls_new) Tls* oc_tls_new(SecureCtx* sc, int is_server, int id) {
  if (!sc->ctx) {
    glue::ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "SSL_new");
    return nullptr;
  }
  auto* w = new Tls();
  w->id = id;
  w->is_server = is_server != 0;
  w->ssl = SSLPointer(SSL_new(sc->ctx.get()));
  if (!w->ssl) {
    delete w;
    glue::ThrowCrypto(ERR_get_error(), "SSL_new");
    return nullptr;
  }
  SSL_CTX_sess_set_get_cb(sc->ctx.get(), GetSessionCallback);
  SSL_CTX_sess_set_new_cb(sc->ctx.get(), NewSessionCallback);

  w->enc_in = BIO_new(BIO_s_mem());
  w->enc_out = BIO_new(BIO_s_mem());
  // NodeBIO reads as empty-and-retry, never EOF, until data arrives.
  BIO_set_mem_eof_return(w->enc_in, -1);
  BIO_set_mem_eof_return(w->enc_out, -1);
  SSL_set_bio(w->ssl.get(), w->enc_in, w->enc_out);
  SSL_set_verify(w->ssl.get(), SSL_VERIFY_NONE, VerifyCallback);
  SSL_set_mode(w->ssl.get(), SSL_MODE_RELEASE_BUFFERS);
  SSL_set_mode(w->ssl.get(), SSL_MODE_AUTO_RETRY);
  SSL_set_app_data(w->ssl.get(), w);
  SSL_set_info_callback(w->ssl.get(), SSLInfoCallback);
  if (w->is_server) SSL_CTX_set_tlsext_servername_callback(sc->ctx.get(), SelectSNIContextCallback);
  ConfigureSecureContext(sc);
  SSL_set_cert_cb(w->ssl.get(), SSLCertCallback, w);
  if (w->is_server) SSL_set_accept_state(w->ssl.get());
  else SSL_set_connect_state(w->ssl.get());
  return w;
}

/** Destroy: frees the SSL and its BIOs. */
EXPORT(oc_tls_free) void oc_tls_free(Tls* w) { delete w; }

/** OnStreamRead's Commit: encrypted bytes from the underlying stream into enc_in. */
EXPORT(oc_tls_enc_in) void oc_tls_enc_in(Tls* w, const unsigned char* data, size_t len) {
  if (len > 0) BIO_write(w->enc_in, data, static_cast<int>(len));
}

EXPORT(oc_tls_enc_out_pending) size_t oc_tls_enc_out_pending(Tls* w) { return BIO_pending(w->enc_out); }

/** Takes up to `len` encrypted bytes from enc_out into `into`; the count taken. */
EXPORT(oc_tls_enc_out_take) int oc_tls_enc_out_take(Tls* w, unsigned char* into, int len) { return BIO_read(w->enc_out, into, len); }

/**
 * SSL_read, then SSL_get_error at once as ClearOut needs: bytes read (> 0), or -(SSL_get_error).
 * For SSL_ERROR_SSL and SSL_ERROR_SYSCALL the error details are recorded for oc_tls_error.
 */
EXPORT(oc_tls_read) int oc_tls_read(Tls* w, unsigned char* into, int len) {
  MarkPopErrorOnReturn mark_pop_error_on_return;
  int read = SSL_read(w->ssl.get(), into, len);
  if (read > 0) return read;
  int err = SSL_get_error(w->ssl.get(), read);
  if (err == SSL_ERROR_SSL || err == SSL_ERROR_SYSCALL) RecordSSLError(w);
  return -err;
}

/** SSL_write as ClearIn and DoWrite call it: the count written, or -(SSL_get_error) with the BIO error recorded. */
EXPORT(oc_tls_write) int oc_tls_write(Tls* w, const unsigned char* data, int len) {
  MarkPopErrorOnReturn mark_pop_error_on_return;
  int written = SSL_write(w->ssl.get(), data, len);
  if (written > 0) return written;
  int err = SSL_get_error(w->ssl.get(), written);
  if (err == SSL_ERROR_SSL || err == SSL_ERROR_SYSCALL) RecordSSLError(w);
  return -err;
}

/** The recorded error: message, library, function, reason, NUL-separated, then 1 if it has a reason. */
EXPORT(oc_tls_error) void oc_tls_error(Tls* w) {
  std::string out = w->error_message;
  out.push_back('\0');
  out += w->error_library;
  out.push_back('\0');
  out += w->error_function;
  out.push_back('\0');
  out += w->error_reason;
  out.push_back('\0');
  out.push_back(w->error_has_details ? '1' : '0');
  glue::SetOut(out);
}

/** DoShutdown's close_notify. */
EXPORT(oc_tls_shutdown) void oc_tls_shutdown(Tls* w) {
  MarkPopErrorOnReturn mark_pop_error_on_return;
  if (SSL_shutdown(w->ssl.get()) == 0) SSL_shutdown(w->ssl.get());
}

EXPORT(oc_tls_set_verify_mode) void oc_tls_set_verify_mode(Tls* w, int request_cert, int reject_unauthorized) {
  int verify_mode;
  if (w->is_server) {
    if (!request_cert) {
      verify_mode = SSL_VERIFY_NONE;
    } else {
      verify_mode = SSL_VERIFY_PEER;
      if (reject_unauthorized) verify_mode |= SSL_VERIFY_FAIL_IF_NO_PEER_CERT;
    }
  } else {
    verify_mode = SSL_VERIFY_NONE;
  }
  SSL_set_verify(w->ssl.get(), verify_mode, VerifyCallback);
}

EXPORT(oc_tls_enable_keylog) void oc_tls_enable_keylog(SecureCtx* sc) { SSL_CTX_set_keylog_callback(sc->ctx.get(), KeylogCallback); }

EXPORT(oc_tls_enable_alpn_cb) void oc_tls_enable_alpn_cb(Tls* w) {
  w->alpn_callback_enabled = true;
  SSL_CTX_set_alpn_select_cb(SSL_get_SSL_CTX(w->ssl.get()), SelectALPNCallback, nullptr);
}

EXPORT(oc_tls_set_alpn) void oc_tls_set_alpn(Tls* w, const unsigned char* protos, size_t len) {
  if (!w->is_server) {
    SSL_set_alpn_protos(w->ssl.get(), protos, static_cast<unsigned int>(len));
    return;
  }
  w->alpn_protos.assign(protos, protos + len);
  SSL_CTX_set_alpn_select_cb(SSL_get_SSL_CTX(w->ssl.get()), SelectALPNCallback, nullptr);
}

/** GetALPNNegotiatedProto: the protocol in oc_out; 0 when none. */
EXPORT(oc_tls_alpn) int oc_tls_alpn(Tls* w) {
  const unsigned char* proto;
  unsigned int len;
  SSL_get0_alpn_selected(w->ssl.get(), &proto, &len);
  if (len == 0) return 0;
  glue::SetOut(proto, len);
  return 1;
}

/** GetServername: 1 with the name in oc_out, 0 for false. */
EXPORT(oc_tls_get_servername) int oc_tls_get_servername(Tls* w) {
  auto servername = w->ssl.getServerName();
  if (!servername.has_value()) return 0;
  glue::SetOut(servername->data(), servername->size());
  return 1;
}

EXPORT(oc_tls_set_servername) void oc_tls_set_servername(Tls* w, const char* name) { SSL_set_tlsext_host_name(w->ssl.get(), name); }

/** SetSession: 1; 0 when the bytes are no session (Node returns quietly); -1 when SSL_set_session failed. */
EXPORT(oc_tls_set_session) int oc_tls_set_session(Tls* w, const unsigned char* data, size_t len) {
  const unsigned char* p = data;
  SSLSessionPointer sess(d2i_SSL_SESSION(nullptr, &p, static_cast<long>(len)));
  if (sess == nullptr) return 0;
  return w->ssl.setSession(sess) ? 1 : -1;
}

/** GetSession: 1 with the session in oc_out, 0 for none. */
EXPORT(oc_tls_get_session) int oc_tls_get_session(Tls* w) {
  SSL_SESSION* sess = SSL_get_session(w->ssl.get());
  if (sess == nullptr) return 0;
  int slen = i2d_SSL_SESSION(sess, nullptr);
  if (slen <= 0) return 0;
  std::string out(slen, '\0');
  unsigned char* p = reinterpret_cast<unsigned char*>(out.data());
  i2d_SSL_SESSION(sess, &p);
  glue::SetOut(out);
  return 1;
}

EXPORT(oc_tls_load_session) void oc_tls_load_session(Tls* w, const unsigned char* data, size_t len) {
  const unsigned char* p = data;
  w->next_sess.reset(d2i_SSL_SESSION(nullptr, &p, static_cast<long>(len)));
}

EXPORT(oc_tls_session_reused) int oc_tls_session_reused(Tls* w) { return SSL_session_reused(w->ssl.get()) ? 1 : 0; }

/** GetTLSTicket: 1 with the ticket in oc_out, 0 for undefined. */
EXPORT(oc_tls_ticket) int oc_tls_ticket(Tls* w) {
  SSL_SESSION* sess = SSL_get_session(w->ssl.get());
  if (sess == nullptr) return 0;
  const unsigned char* ticket;
  size_t length;
  SSL_SESSION_get0_ticket(sess, &ticket, &length);
  if (ticket == nullptr) return 0;
  glue::SetOut(ticket, length);
  return 1;
}

/** VerifyError: the X509_V_ERR code (0 when verified), with ErrorCode and the reason NUL-separated in oc_out. */
EXPORT(oc_tls_verify_error) int oc_tls_verify_error(Tls* w) {
  long err = w->ssl.verifyPeerCertificate().value_or(X509_V_ERR_UNABLE_TO_GET_ISSUER_CERT);
  if (err == X509_V_OK) return 0;
  std::string out = X509Pointer::ErrorCode(static_cast<int32_t>(err));
  out.push_back('\0');
  out += X509Pointer::ErrorReason(static_cast<int32_t>(err)).value_or("");
  glue::SetOut(out);
  return static_cast<int>(err);
}

/** GetCipherInfo: 1 with name, standard name, and version NUL-separated ('\x01' for undefined); 0 when no cipher. */
EXPORT(oc_tls_cipher) int oc_tls_cipher(Tls* w) {
  if (w->ssl.getCipher() == nullptr) return 0;
  std::string out;
  for (auto value : {w->ssl.getCipherName(), w->ssl.getCipherStandardName(), w->ssl.getCipherVersion()}) {
    if (value.has_value()) out.append(*value);
    else out.push_back('\x01');
    out.push_back('\0');
  }
  glue::SetOut(out);
  return 1;
}

EXPORT(oc_tls_protocol) const char* oc_tls_protocol(Tls* w) { return SSL_get_version(w->ssl.get()); }

/**
 * GetEphemeralKey (clients): kind (0 none, 1 DH, 2 ECDH, 3 TLSGroup), size (1 and 2), and the curve
 * or group name (2 and 3) in oc_out. TLSGroup is the negotiated group when the peer's temporary key
 * is none of those (a hybrid group such as X25519MLKEM768).
 */
EXPORT(oc_tls_ephemeral_key) int oc_tls_ephemeral_key(Tls* w, int* size) {
  if (EVPKeyPointer key = w->ssl.getPeerTempKey()) {
    const auto* algorithm = key.getAlgorithm();
    if (algorithm == &ncrypto::KeyAlgorithm::DH) {
      *size = key.bits();
      return 1;
    }
    if (algorithm == &ncrypto::KeyAlgorithm::EC || algorithm == &ncrypto::KeyAlgorithm::X25519 || algorithm == &ncrypto::KeyAlgorithm::X448) {
      const char* curve_name = nullptr;
      if (algorithm == &ncrypto::KeyAlgorithm::EC) {
        const int nid = ncrypto::Ec::GetCurveId(key);
        if (nid != NID_undef) curve_name = OBJ_nid2sn(nid);
      } else {
        curve_name = algorithm->name();
      }
      if (curve_name != nullptr) {
        glue::SetOut(std::string(curve_name));
        *size = key.bits();
        return 2;
      }
    }
  }
  if (auto name = w->ssl.getNegotiatedGroup()) {
    glue::SetOut(std::string(*name));
    return 3;
  }
  return 0;
}

/** GetFinished (0) or GetPeerFinished (1): 1 with the bytes in oc_out, 0 for none. */
EXPORT(oc_tls_finished) int oc_tls_finished(Tls* w, int peer) {
  char dummy[1];
  size_t len = peer ? SSL_get_peer_finished(w->ssl.get(), dummy, sizeof dummy) : SSL_get_finished(w->ssl.get(), dummy, sizeof dummy);
  if (len == 0) return 0;
  std::string out(len, '\0');
  if (peer) SSL_get_peer_finished(w->ssl.get(), out.data(), len);
  else SSL_get_finished(w->ssl.get(), out.data(), len);
  glue::SetOut(out);
  return 1;
}

/** GetSharedSigalgs: the names NUL-separated in oc_out. */
EXPORT(oc_tls_shared_sigalgs) void oc_tls_shared_sigalgs(Tls* w) {
  SSL* ssl = w->ssl.get();
  int nsig = SSL_get_shared_sigalgs(ssl, 0, nullptr, nullptr, nullptr, nullptr, nullptr);
  std::string out;
  for (int i = 0; i < nsig; i++) {
    int hash_nid;
    int sign_nid;
    std::string sig_with_md;
    SSL_get_shared_sigalgs(ssl, i, &sign_nid, &hash_nid, nullptr, nullptr, nullptr);
    switch (sign_nid) {
      case EVP_PKEY_RSA:
        sig_with_md = "RSA+";
        break;
      case EVP_PKEY_RSA_PSS:
        sig_with_md = "RSA-PSS+";
        break;
      case EVP_PKEY_DSA:
        sig_with_md = "DSA+";
        break;
      case EVP_PKEY_EC:
        sig_with_md = "ECDSA+";
        break;
      case NID_ED25519:
        sig_with_md = "Ed25519+";
        break;
      case NID_ED448:
        sig_with_md = "Ed448+";
        break;
      case NID_id_GostR3410_2001:
        sig_with_md = "gost2001+";
        break;
      case NID_id_GostR3410_2012_256:
        sig_with_md = "gost2012_256+";
        break;
      case NID_id_GostR3410_2012_512:
        sig_with_md = "gost2012_512+";
        break;
      default: {
        const char* sn = OBJ_nid2sn(sign_nid);
        sig_with_md = sn != nullptr ? std::string(sn) + "+" : "UNDEF+";
        break;
      }
    }
    const char* sn_hash = OBJ_nid2sn(hash_nid);
    sig_with_md += sn_hash != nullptr ? std::string(sn_hash) : "UNDEF";
    out += sig_with_md;
    out.push_back('\0');
  }
  glue::SetOut(out);
}

/** ExportKeyingMaterial: 1 with the bytes in oc_out; 0 after recording the error. `context_len` < 0: no context. */
EXPORT(oc_tls_export_keying_material) int oc_tls_export_keying_material(Tls* w, uint32_t olen, const char* label, size_t label_len, const unsigned char* context, int context_len) {
  std::string out(olen, '\0');
  if (SSL_export_keying_material(w->ssl.get(), reinterpret_cast<unsigned char*>(out.data()), olen, label, label_len, context_len < 0 ? nullptr : context,
                                 context_len < 0 ? 0 : context_len, context_len >= 0) != 1) {
    glue::ThrowCrypto(ERR_get_error(), "SSL_export_keying_material");
    return 0;
  }
  glue::SetOut(out);
  return 1;
}

/** Renegotiate: 1, or 0 after recording ThrowCryptoError's error. */
EXPORT(oc_tls_renegotiate) int oc_tls_renegotiate(Tls* w) {
  ClearErrorOnReturn clear_error_on_return;
  if (SSL_renegotiate(w->ssl.get()) != 1) {
    glue::ThrowCrypto(ERR_get_error());
    return 0;
  }
  return 1;
}

/** RequestOCSP. */
EXPORT(oc_tls_request_ocsp) void oc_tls_request_ocsp(Tls* w) { SSL_set_tlsext_status_type(w->ssl.get(), TLSEXT_STATUSTYPE_ocsp); }

/** For TLSExtStatusCallback's server half: staples `data`. */
EXPORT(oc_tls_staple_ocsp) void oc_tls_staple_ocsp(Tls* w, const unsigned char* data, size_t len) {
  unsigned char* copy = static_cast<unsigned char*>(OPENSSL_malloc(len));
  memcpy(copy, data, len);
  if (!SSL_set_tlsext_status_ocsp_resp(w->ssl.get(), copy, len)) OPENSSL_free(copy);
}

/** SSLCertCallback's facts for the binding: the server name (oc_out) and 1 if OCSP was requested. */
EXPORT(oc_tls_cert_cb_info) int oc_tls_cert_cb_info(Tls* w) {
  auto servername = SSLPointer::GetServerName(w->ssl.get());
  if (servername.has_value()) glue::SetOut(servername->data(), servername->size());
  else glue::SetOut("", 0);
  return SSL_get_tlsext_status_type(w->ssl.get()) == TLSEXT_STATUSTYPE_ocsp ? 1 : 0;
}

/**
 * SetKeyCert (what 0, UseSecureContext requiring credentials) and CertCbDone (what 1, not requiring
 * them, then the context's certificate compression): 1, or 0 after recording
 * ThrowCryptoError(err, "SetKeyCert" or "CertCbDone").
 */
EXPORT(oc_tls_use_context) int oc_tls_use_context(Tls* w, SecureCtx* sc, int what) {
  if (!UseSecureContext(w, sc, what == 0)) {
    unsigned long err = ERR_get_error();
    glue::ThrowCrypto(static_cast<uint32_t>(err), what == 0 ? "SetKeyCert" : "CertCbDone");
    return 0;
  }
  if (what == 1) ApplyCertCompression(w, sc);
  return 1;
}

/** SelectSNIContextCallback's switch: the SSL moves to `sc`'s SSL_CTX, with its certificate compression. */
EXPORT(oc_tls_switch_context) void oc_tls_switch_context(Tls* w, SecureCtx* sc) {
  ConfigureSecureContext(sc);
  SSL_set_SSL_CTX(w->ssl.get(), sc->ctx.get());
  SetCACerts(w, sc);
  ApplyCertCompression(w, sc);
}

EXPORT(oc_tls_enable_psk) void oc_tls_enable_psk(Tls* w) {
  SSL_set_psk_server_callback(w->ssl.get(), PskServerCallback);
  SSL_set_psk_client_callback(w->ssl.get(), PskClientCallback);
}

EXPORT(oc_tls_set_psk_hint) int oc_tls_set_psk_hint(Tls* w, const char* hint) { return SSL_use_psk_identity_hint(w->ssl.get(), hint) ? 1 : 0; }

EXPORT(oc_tls_set_max_send_fragment) int oc_tls_set_max_send_fragment(Tls* w, int size) { return static_cast<int>(SSL_set_max_send_fragment(w->ssl.get(), size)); }

/** The peer certificate chain as GetPeerCert orders it: X509 references the binding frees, in oc_out as uint32 pointers. */
EXPORT(oc_tls_peer_chain) int oc_tls_peer_chain(Tls* w, int abbreviated) {
  ClearErrorOnReturn clear_error_on_return;
  const SSLPointer& ssl = w->ssl;
  X509Pointer cert(w->is_server ? SSL_get_peer_certificate(ssl.get()) : nullptr);
  STACK_OF(X509)* ssl_certs = SSL_get_peer_cert_chain(ssl.get());
  if (!cert && (ssl_certs == nullptr || sk_X509_num(ssl_certs) == 0)) return 0;
  std::vector<X509*> chain;
  // Whether the last one is self-signed; the binding then points it at itself.
  auto emit = [&](bool self_loop) {
    std::string out;
    for (X509* x : chain) {
      uint32_t value = static_cast<uint32_t>(reinterpret_cast<uintptr_t>(x));
      for (int i = 0; i < 4; i++) out.push_back(static_cast<char>((value >> (8 * i)) & 0xff));
    }
    out.push_back(self_loop ? 1 : 0);
    glue::SetOut(out);
  };
  if (abbreviated) {
    X509* first = cert ? cert.release() : X509_dup(sk_X509_value(ssl_certs, 0));
    chain.push_back(first);
    emit(false);
    return 1;
  }
  // CloneSSLCerts.
  StackOfX509 peer_certs(sk_X509_new(nullptr));
  if (cert) sk_X509_push(peer_certs.get(), cert.release());
  for (int i = 0; i < sk_X509_num(ssl_certs); i++) sk_X509_push(peer_certs.get(), X509_dup(sk_X509_value(ssl_certs, i)));
  // AddIssuerChainToObject.
  X509Pointer current(sk_X509_delete(peer_certs.get(), 0));
  chain.push_back(X509_dup(current.get()));
  for (;;) {
    int i;
    for (i = 0; i < sk_X509_num(peer_certs.get()); i++) {
      X509View ca(sk_X509_value(peer_certs.get(), i));
      if (!current.view().isIssuedBy(ca)) continue;
      chain.push_back(X509_dup(ca.get()));
      current.reset(sk_X509_delete(peer_certs.get(), i));
      break;
    }
    if (i == sk_X509_num(peer_certs.get())) break;
  }
  // GetLastIssuedCert.
  while (!current.view().isIssuedBy(current.view())) {
    auto ca = X509Pointer::IssuerFrom(ssl, current.view());
    if (!ca) break;
    chain.push_back(X509_dup(ca.get()));
    if (current.get() == ca.get()) break;
    current = std::move(ca);
  }
  emit(current.view().isIssuedBy(current.view()));
  return 1;
}

/**
 * GetPeerX509Certificate (Node 26's X509Certificate::GetPeerCert): the certificate, then copies of
 * its issuers from the peer chain, as X509 references in oc_out; 0 for none. The peer chain belongs
 * to the SSL session and is left as it is; on a client its first entry is the certificate itself.
 */
EXPORT(oc_tls_peer_x509) int oc_tls_peer_x509(Tls* w) {
  ClearErrorOnReturn clear_error_on_return;
  const STACK_OF(X509)* ssl_certs = SSL_get_peer_cert_chain(w->ssl.get());
  int issuers_start = 0;
  X509Pointer cert;
  if (w->is_server) cert = X509Pointer::PeerFrom(w->ssl);
  if (!cert && (ssl_certs == nullptr || sk_X509_num(ssl_certs) == 0)) return 0;
  if (!cert) {
    const X509* leaf = sk_X509_value(ssl_certs, 0);
    if (leaf != nullptr) cert = X509View(leaf).clone();
    issuers_start = 1;
  }
  if (!cert) return 0;
  std::vector<X509*> chain{cert.release()};
  const int count = ssl_certs == nullptr ? 0 : sk_X509_num(ssl_certs);
  for (int i = issuers_start; i < count; i++) chain.push_back(X509_dup(sk_X509_value(ssl_certs, i)));
  std::string out;
  for (X509* x : chain) {
    uint32_t value = static_cast<uint32_t>(reinterpret_cast<uintptr_t>(x));
    for (int i = 0; i < 4; i++) out.push_back(static_cast<char>((value >> (8 * i)) & 0xff));
  }
  glue::SetOut(out);
  return 1;
}

/** GetCert and X509Certificate::GetCert: this side's certificate as an X509 reference; null for none. */
EXPORT(oc_tls_own_x509) X509* oc_tls_own_x509(Tls* w) {
  auto cert = X509View::From(w->ssl);
  if (!cert) return nullptr;
  return cert.clone().release();
}

/** For tests and the preview: the SSL's peer certificate DER (oc_out), or 0. */
EXPORT(oc_tls_is_init_finished) int oc_tls_is_init_finished(Tls* w) { return SSL_is_init_finished(w->ssl.get()) ? 1 : 0; }

/** getSecurityLevel for crypto.getOpenSSLSecLevelCrypto: the default context's level, or -1. */
EXPORT(oc_ssl_security_level) int oc_ssl_security_level() {
  auto level = SSLPointer::getSecurityLevel();
  return level.has_value() ? *level : -1;
}

/** ERR_set_mark and ERR_pop_to_mark, around the binding's code that OpenSSL calls back. */
EXPORT(oc_err_set_mark) void oc_err_set_mark() { ERR_set_mark(); }
EXPORT(oc_err_pop_to_mark) void oc_err_pop_to_mark() { ERR_pop_to_mark(); }

/** ERR_error_string_n for an error code, into oc_out. */
EXPORT(oc_error_string) void oc_error_string(uint32_t err) {
  char buf[256];
  ERR_error_string_n(err, buf, sizeof(buf));
  glue::SetOut(std::string(buf));
}

/**
 * EnginePointer::getEngineByName: ENGINE_by_id, else the dynamic engine loading `name` as a shared
 * object. With `set_default_flags` >= 0, setAsDefault on what was found (1 or 0). Otherwise 1 when
 * found, or 0 with the errors CryptoErrorList captured (newest first) NUL-separated in oc_out.
 */
EXPORT(oc_engine) int oc_engine(const char* name, double set_default_flags) {
  std::string errors;
  ENGINE* engine;
  {
    ERR_set_mark();
    engine = ENGINE_by_id(name);
    if (engine == nullptr) {
      engine = ENGINE_by_id("dynamic");
      if (engine != nullptr) {
        if (!ENGINE_ctrl_cmd_string(engine, "SO_PATH", name, 0) || !ENGINE_ctrl_cmd_string(engine, "LOAD", nullptr, 0)) {
          ENGINE_free(engine);
          engine = nullptr;
        }
      }
    }
    std::vector<std::string> captured;
    while (const auto err = ERR_get_error()) {
      char buf[256];
      ERR_error_string_n(err, buf, sizeof(buf));
      captured.insert(captured.begin(), buf);
    }
    ERR_pop_to_mark();
    for (const auto& line : captured) {
      errors += line;
      errors.push_back('\0');
    }
  }
  if (set_default_flags >= 0) {
    if (engine == nullptr) return 0;
    ClearErrorOnReturn clear_error_on_return;
    int ok = ENGINE_set_default(engine, static_cast<unsigned int>(set_default_flags)) != 0 ? 1 : 0;
    ENGINE_free(engine);
    return ok;
  }
  if (engine != nullptr) {
    ENGINE_free(engine);
    return 1;
  }
  glue::SetOut(errors);
  return 0;
}
