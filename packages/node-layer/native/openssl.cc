// The parts of Node's src/crypto/*.cc that sit below V8, over ncrypto and OpenSSL, for
// src/bindings/crypto-*.ts. Each function mirrors the C++ it names; where that C++ throws, this
// records the error (oc_error_*) and returns a failure value, and the binding throws it in JS.
// Byte results go to one output buffer (oc_out_*), which the binding copies out before the next call.
#include <algorithm>
#include <climits>
#include <cstdint>
#include <cstring>
#include <string>
#include <vector>

#include "ncrypto.h"

#define EXPORT(name) extern "C" __attribute__((export_name(#name)))

using ncrypto::BignumPointer;
using ncrypto::Cipher;
using ncrypto::CipherCtxPointer;
using ncrypto::DataPointer;

namespace {

// --- Output buffer ---------------------------------------------------------------------------

DataPointer g_out;

void SetOut(DataPointer&& data) { g_out = std::move(data); }
void SetOut(const void* data, size_t len) {
  auto copy = DataPointer::Alloc(len);
  if (len > 0) memcpy(copy.get(), data, len);
  g_out = std::move(copy);
}
void SetOut(const std::string& text) { SetOut(text.data(), text.size()); }

// --- Pending errors ----------------------------------------------------------------------------

/** What the binding throws: a Node error by code, or ThrowCryptoError's error from the OpenSSL queue. */
enum class ErrorKind : int { None = 0, Node = 1, Crypto = 2, CryptoList = 3 };

struct PendingError {
  ErrorKind kind = ErrorKind::None;
  std::string code;
  std::string message;
  uint32_t openssl = 0;
  std::vector<std::string> stack;
} g_error;

/** THROW_ERR_*(env, message): an empty message takes the code's default in the binding. */
void ThrowNode(const char* code, std::string message = "") {
  g_error = PendingError{ErrorKind::Node, code, std::move(message), 0, {}};
}

/** CryptoErrorStore::Capture: every queued error, oldest first. */
std::vector<std::string> CaptureErrors() {
  std::vector<std::string> errors;
  while (const uint32_t err = ERR_get_error()) {
    char buf[256];
    ERR_error_string_n(err, buf, sizeof(buf));
    errors.emplace_back(buf);
  }
  std::reverse(errors.begin(), errors.end());
  return errors;
}

/** ThrowCryptoError(env, err, message). */
void ThrowCrypto(uint32_t err, const char* message = nullptr) {
  char buffer[128] = {0};
  if (err != 0 || message == nullptr) {
    ERR_error_string_n(err, buffer, sizeof(buffer));
    message = buffer;
  }
  std::string text = message;
  g_error = PendingError{ErrorKind::Crypto, "", std::move(text), err, CaptureErrors()};
}

/** CryptoErrorStore::ToException with no message: the last captured error is the message. */
void ThrowCryptoList(const char* fallback) {
  auto errors = CaptureErrors();
  if (errors.empty()) errors.emplace_back(fallback);
  std::string message = errors.back();
  errors.pop_back();
  g_error = PendingError{ErrorKind::CryptoList, "", std::move(message), 0, std::move(errors)};
}

}  // namespace

EXPORT(oc_malloc) void* oc_malloc(size_t size) { return malloc(size); }
EXPORT(oc_free) void oc_free(void* pointer) { free(pointer); }
EXPORT(oc_out_ptr) const void* oc_out_ptr() { return g_out.get(); }
EXPORT(oc_out_len) size_t oc_out_len() { return g_out.size(); }
EXPORT(oc_out_release) void oc_out_release() { g_out.reset(); }

EXPORT(oc_error_kind) int oc_error_kind() { return static_cast<int>(g_error.kind); }
EXPORT(oc_error_code) const char* oc_error_code() { return g_error.code.c_str(); }
EXPORT(oc_error_message) const char* oc_error_message() { return g_error.message.c_str(); }
EXPORT(oc_error_openssl) uint32_t oc_error_openssl() { return g_error.openssl; }
EXPORT(oc_error_stack_size) size_t oc_error_stack_size() { return g_error.stack.size(); }
EXPORT(oc_error_stack) const char* oc_error_stack(size_t i) { return g_error.stack[i].c_str(); }
EXPORT(oc_error_clear) void oc_error_clear() { g_error = PendingError{}; }
/** error::Decorate's library and reason strings for an OpenSSL error code; null when it has none. */
EXPORT(oc_error_lib) const char* oc_error_lib(uint32_t err) { return ERR_lib_error_string(err); }
EXPORT(oc_error_reason) const char* oc_error_reason(uint32_t err) { return ERR_reason_error_string(err); }
EXPORT(oc_error_lib_id) int oc_error_lib_id(uint32_t err) { return ERR_GET_LIB(err); }
EXPORT(oc_clear_errors) void oc_clear_errors() { ERR_clear_error(); }

// --- crypto_cipher.cc ----------------------------------------------------------------------------

namespace {

constexpr unsigned kNoAuthTagLength = static_cast<unsigned>(-1);

/** CipherBase, without the V8 wrapper. */
struct CipherBase {
  enum Kind { kCipher, kDecipher };
  enum AuthTagState { kAuthTagUnknown, kAuthTagSetByUser, kAuthTagComputed };
  enum UpdateResult { kSuccess, kErrorMessageSize, kErrorState };

  CipherCtxPointer ctx_;
  Kind kind_;
  AuthTagState auth_tag_state_ = kAuthTagUnknown;
  unsigned auth_tag_len_ = kNoAuthTagLength;
  unsigned char auth_tag_[EVP_GCM_TLS_TAG_LEN > 16 ? EVP_GCM_TLS_TAG_LEN : 16] = {};
  bool pending_auth_failed_ = false;
  int max_message_size_ = 0;

  explicit CipherBase(Kind kind) : kind_(kind) {}

  bool IsAuthenticatedMode() const { return Cipher::FromCtx(ctx_).isSupportedAuthenticatedMode(); }

  bool InitAuthenticated(const char* cipher_type, int iv_len, unsigned auth_tag_len) {
    ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
    if (!ctx_.setIvLength(iv_len)) {
      ThrowNode("ERR_CRYPTO_INVALID_IV");
      return false;
    }
    if (ctx_.isGcmMode()) {
      if (auth_tag_len != kNoAuthTagLength) {
        if (!Cipher::IsValidGCMTagLength(auth_tag_len)) {
          ThrowNode("ERR_CRYPTO_INVALID_AUTH_TAG", "Invalid authentication tag length: " + std::to_string(auth_tag_len));
          return false;
        }
        auth_tag_len_ = auth_tag_len;
      }
    } else {
      if (auth_tag_len == kNoAuthTagLength) {
        if (ctx_.isChaCha20Poly1305()) {
          auth_tag_len = EVP_CHACHAPOLY_TLS_TAG_LEN;
        } else {
          ThrowNode("ERR_CRYPTO_INVALID_AUTH_TAG", std::string("authTagLength required for ") + cipher_type);
          return false;
        }
      }
      if (!ctx_.setAeadTagLength(auth_tag_len)) {
        ThrowNode("ERR_CRYPTO_INVALID_AUTH_TAG", "Invalid authentication tag length: " + std::to_string(auth_tag_len));
        return false;
      }
      auth_tag_len_ = auth_tag_len;
      if (ctx_.isCcmMode()) {
        max_message_size_ = INT_MAX;
        if (iv_len == 12) max_message_size_ = 16777215;
        if (iv_len == 13) max_message_size_ = 65535;
      }
    }
    return true;
  }

  bool CommonInit(const char* cipher_type, const Cipher& cipher, const unsigned char* key, int key_len, const unsigned char* iv, int iv_len,
                  unsigned auth_tag_len) {
    ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
    ctx_ = CipherCtxPointer::New();
    if (cipher.isWrapMode()) ctx_.setAllowWrap();
    const bool encrypt = (kind_ == kCipher);
    if (!ctx_.init(cipher, encrypt)) {
      ThrowCrypto(mark_pop_error_on_return.peekError(), "Failed to initialize cipher");
      return false;
    }
    if (cipher.isSupportedAuthenticatedMode()) {
      if (!InitAuthenticated(cipher_type, iv_len, auth_tag_len)) return false;
    }
    if (!ctx_.setKeyLength(key_len)) {
      ctx_.reset();
      ThrowNode("ERR_CRYPTO_INVALID_KEYLEN");
      return false;
    }
    if (!ctx_.init(Cipher(), encrypt, key, iv)) {
      ThrowCrypto(mark_pop_error_on_return.peekError(), "Failed to initialize cipher");
      return false;
    }
    return true;
  }

  bool InitIv(const char* cipher_type, const unsigned char* key, int key_len, const unsigned char* iv, int iv_size, unsigned auth_tag_len) {
    ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
    auto cipher = Cipher::FromName(cipher_type);
    if (!cipher) {
      ThrowNode("ERR_CRYPTO_UNKNOWN_CIPHER");
      return false;
    }
    const int expected_iv_len = cipher.getIvLength();
    const bool has_iv = iv_size > 0;
    if (!has_iv && expected_iv_len != 0) {
      ThrowNode("ERR_CRYPTO_INVALID_IV");
      return false;
    }
    if (!cipher.isSupportedAuthenticatedMode() && has_iv && iv_size != expected_iv_len) {
      ThrowNode("ERR_CRYPTO_INVALID_IV");
      return false;
    }
    if (cipher.isChaCha20Poly1305() && iv_size > 12) {
      ThrowNode("ERR_CRYPTO_INVALID_IV");
      return false;
    }
    return CommonInit(cipher_type, cipher, key, key_len, iv, iv_size, auth_tag_len);
  }

  bool CheckCCMMessageLength(int message_len) {
    if (message_len > max_message_size_) {
      ThrowNode("ERR_CRYPTO_INVALID_MESSAGELEN");
      return false;
    }
    return true;
  }

  UpdateResult Update(const unsigned char* data, size_t len, DataPointer* out) {
    if (!ctx_ || len > INT_MAX) return kErrorState;
    ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
    if (ctx_.isCcmMode() && !CheckCCMMessageLength(static_cast<int>(len))) return kErrorMessageSize;
    const int block_size = ctx_.getBlockSize();
    if (len + block_size > INT_MAX) return kErrorState;
    int buf_len = static_cast<int>(len) + block_size;
    ncrypto::Buffer<const unsigned char> buffer = {.data = data, .len = len};
    if (kind_ == kCipher && ctx_.isWrapMode() && !ctx_.update(buffer, nullptr, &buf_len)) return kErrorState;
    *out = DataPointer::Alloc(buf_len);
    bool r = ctx_.update(buffer, static_cast<unsigned char*>(out->get()), &buf_len);
    *out = out->resize(buf_len);
    if (!r && kind_ == kDecipher && ctx_.isCcmMode()) {
      pending_auth_failed_ = true;
      return kSuccess;
    }
    return r ? kSuccess : kErrorState;
  }

  bool Final(DataPointer* out) {
    if (!ctx_) return false;
    *out = DataPointer::Alloc(static_cast<size_t>(ctx_.getBlockSize()));
    bool ok;
    if (kind_ == kDecipher && ctx_.isCcmMode()) {
      ok = !pending_auth_failed_;
      *out = DataPointer::Alloc(0);
    } else {
      int out_len = static_cast<int>(out->size());
      ok = ctx_.update({}, static_cast<unsigned char*>(out->get()), &out_len, true);
      *out = out->resize(out_len);
      if (ok && kind_ == kCipher && IsAuthenticatedMode()) {
        if (auth_tag_len_ == kNoAuthTagLength) auth_tag_len_ = EVP_GCM_TLS_TAG_LEN;
        ok = ctx_.getAeadTag(auth_tag_len_, auth_tag_);
        if (ok) auth_tag_state_ = kAuthTagComputed;
      }
    }
    ctx_.reset();
    return ok;
  }
};

}  // namespace

/** CipherBase::New with InitIv: `iv_size` -1 for a null IV, `auth_tag_len` kNoAuthTagLength for none. */
EXPORT(oc_cipher_new)
CipherBase* oc_cipher_new(int encrypt, const char* cipher_type, const unsigned char* key, int key_len, const unsigned char* iv, int iv_size,
                          unsigned auth_tag_len) {
  auto* cipher = new CipherBase(encrypt ? CipherBase::kCipher : CipherBase::kDecipher);
  if (!cipher->InitIv(cipher_type, key, key_len, iv, iv_size < 0 ? 0 : iv_size, auth_tag_len)) {
    delete cipher;
    return nullptr;
  }
  return cipher;
}

EXPORT(oc_cipher_free) void oc_cipher_free(CipherBase* cipher) { delete cipher; }

/** CipherBase::Update: 1 with the output in oc_out, 0 after recording the error to throw. */
EXPORT(oc_cipher_update) int oc_cipher_update(CipherBase* cipher, const unsigned char* data, size_t size) {
  ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
  if (size > INT_MAX) {
    ThrowNode("ERR_OUT_OF_RANGE", "data is too long");
    return 0;
  }
  DataPointer out;
  auto r = cipher->Update(data, size, &out);
  if (r != CipherBase::kSuccess) {
    if (r == CipherBase::kErrorState) ThrowCrypto(mark_pop_error_on_return.peekError(), "Trying to add data in unsupported state");
    return 0;
  }
  SetOut(std::move(out));
  return 1;
}

EXPORT(oc_cipher_final) int oc_cipher_final(CipherBase* cipher) {
  ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
  if (!cipher->ctx_) {
    ThrowNode("ERR_CRYPTO_INVALID_STATE");
    return 0;
  }
  const bool is_auth_mode = cipher->IsAuthenticatedMode();
  DataPointer out;
  if (!cipher->Final(&out)) {
    ThrowCrypto(mark_pop_error_on_return.peekError(), is_auth_mode ? "Unsupported state or unable to authenticate data" : "Unsupported state");
    return 0;
  }
  SetOut(std::move(out));
  return 1;
}

EXPORT(oc_cipher_set_auto_padding) int oc_cipher_set_auto_padding(CipherBase* cipher, int auto_padding) {
  if (!cipher->ctx_) return 0;
  ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
  return cipher->ctx_.setPadding(auto_padding != 0);
}

/** GetAuthTag: 1 with the tag in oc_out, 0 for undefined. */
EXPORT(oc_cipher_get_auth_tag) int oc_cipher_get_auth_tag(CipherBase* cipher) {
  if (cipher->ctx_ || cipher->kind_ != CipherBase::kCipher || cipher->auth_tag_len_ == kNoAuthTagLength ||
      cipher->auth_tag_state_ != CipherBase::kAuthTagComputed)
    return 0;
  SetOut(cipher->auth_tag_, cipher->auth_tag_len_);
  return 1;
}

/** SetAuthTag: 1 true, 0 false, -1 thrown; 2 true after DEP0182's deprecation warning is due. */
EXPORT(oc_cipher_set_auth_tag) int oc_cipher_set_auth_tag(CipherBase* cipher, const char* tag, size_t size) {
  if (!cipher->ctx_ || !cipher->IsAuthenticatedMode() || cipher->kind_ != CipherBase::kDecipher ||
      cipher->auth_tag_state_ != CipherBase::kAuthTagUnknown)
    return 0;
  if (size > INT_MAX) {
    ThrowNode("ERR_OUT_OF_RANGE", "buffer is too big");
    return -1;
  }
  unsigned tag_len = static_cast<unsigned>(size);
  bool is_valid;
  if (cipher->ctx_.isGcmMode()) {
    is_valid = (cipher->auth_tag_len_ == kNoAuthTagLength || cipher->auth_tag_len_ == tag_len) && Cipher::IsValidGCMTagLength(tag_len);
  } else {
    is_valid = cipher->auth_tag_len_ == tag_len;
  }
  if (!is_valid) {
    ThrowNode("ERR_CRYPTO_INVALID_AUTH_TAG", "Invalid authentication tag length: " + std::to_string(tag_len));
    return -1;
  }
  const bool warn = cipher->ctx_.isGcmMode() && cipher->auth_tag_len_ == kNoAuthTagLength && tag_len != EVP_GCM_TLS_TAG_LEN;
  cipher->auth_tag_len_ = tag_len;
  if (!cipher->ctx_.setAeadTag({tag, cipher->auth_tag_len_})) return 0;
  cipher->auth_tag_state_ = CipherBase::kAuthTagSetByUser;
  return warn ? 2 : 1;
}

/** SetAAD: 1 true, 0 false, -1 thrown. */
EXPORT(oc_cipher_set_aad) int oc_cipher_set_aad(CipherBase* cipher, const unsigned char* data, size_t size, int plaintext_len) {
  if (size > INT_MAX) {
    ThrowNode("ERR_OUT_OF_RANGE", "buffer is too big");
    return -1;
  }
  if (!cipher->ctx_ || !cipher->IsAuthenticatedMode()) return 0;
  ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
  int outlen;
  if (cipher->ctx_.isCcmMode()) {
    if (plaintext_len < 0) {
      ThrowNode("ERR_MISSING_ARGS", "options.plaintextLength required for CCM mode with AAD");
      return -1;
    }
    if (!cipher->CheckCCMMessageLength(plaintext_len)) return -1;
    ncrypto::Buffer<const unsigned char> buffer{.data = nullptr, .len = static_cast<size_t>(plaintext_len)};
    if (!cipher->ctx_.update(buffer, nullptr, &outlen)) return 0;
  }
  ncrypto::Buffer<const unsigned char> buffer{.data = data, .len = size};
  return cipher->ctx_.update(buffer, nullptr, &outlen) ? 1 : 0;
}

/** GetCiphers: the names NUL-separated in oc_out. */
EXPORT(oc_get_ciphers) void oc_get_ciphers() {
  std::string names;
  Cipher::ForEach([&](const char* name) {
    names += name;
    names.push_back('\0');
  });
  SetOut(names);
}

/**
 * GetCipherInfo: 0 for undefined; else 1 with `ints` = [ivLength, keyLength, blockSize, nid, isStream]
 * and oc_out = "mode\0name". `name` null means by `nid`; `key_len`/`iv_len` -1 when not given.
 */
EXPORT(oc_cipher_info) int oc_cipher_info(const char* name, int nid, int has_key_len, int test_key_len, int has_iv_len, int test_iv_len, int* ints) {
  const auto cipher = name != nullptr ? Cipher::FromName(name) : Cipher::FromNid(nid);
  if (!cipher) return 0;
  int iv_length = cipher.getIvLength();
  int key_length = cipher.getKeyLength();
  int block_length = cipher.getBlockSize();
  if (has_key_len || has_iv_len) {
    auto ctx = CipherCtxPointer::New();
    if (!ctx.init(cipher, true)) return 0;
    if (has_key_len) {
      if (!ctx.setKeyLength(test_key_len)) return 0;
      key_length = test_key_len;
    }
    if (has_iv_len) {
      if (cipher.isCcmMode()) {
        if (test_iv_len < 7 || test_iv_len > 13) return 0;
      } else if (cipher.isGcmMode()) {
      } else if (cipher.isOcbMode()) {
        if (!ctx.setIvLength(test_iv_len)) return 0;
      } else {
        if (test_iv_len != iv_length) return 0;
      }
      iv_length = test_iv_len;
    }
  }
  ints[0] = iv_length;
  ints[1] = key_length;
  ints[2] = block_length;
  ints[3] = cipher.getNid();
  ints[4] = cipher.isStreamMode() ? 1 : 0;
  std::string text(cipher.getModeLabel());
  text.push_back('\0');
  text += cipher.getName();
  SetOut(text);
  return 1;
}
