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

// --- Jobs ---------------------------------------------------------------------------------------

/**
 * A job's DeriveBits failed: CryptoErrorStore::Capture, with NodeCryptoError's message when the
 * queue is empty (0 DERIVING_BITS_FAILED, 1 KEY_GENERATION_JOB_FAILED, 2 CIPHER_JOB_FAILED, 3 INVALID_KEY_TYPE).
 */
EXPORT(oc_job_failed) void oc_job_failed(int which) {
  static const char* const kMessages[] = {"Deriving bits failed", "Key generation job failed", "Cipher job failed", "Invalid key type"};
  ThrowCryptoList(kMessages[which]);
  ERR_clear_error();
}

// --- crypto_hash.cc, crypto_pbkdf2.cc, crypto_scrypt.cc, crypto_hkdf.cc, crypto_random.cc ------------

/** Digest::FromName: the EVP_MD, or null. */
EXPORT(oc_digest_by_name) const EVP_MD* oc_digest_by_name(const char* name) { return ncrypto::getDigestByName(name); }
EXPORT(oc_digest_size) int oc_digest_size(const EVP_MD* md) { return EVP_MD_get_size(md); }

EXPORT(oc_pbkdf2)
int oc_pbkdf2(const EVP_MD* md, const char* pass, size_t pass_len, const unsigned char* salt, size_t salt_len, uint32_t iterations, int length) {
  auto dp = ncrypto::pbkdf2(md, {pass, pass_len}, {salt, salt_len}, iterations, length);
  if (!dp) return 0;
  SetOut(std::move(dp));
  return 1;
}

/** ScryptTraits::AdditionalConfig's parameter check: 1 valid; 0 after recording the error. */
EXPORT(oc_scrypt_check) int oc_scrypt_check(uint32_t N, uint32_t r, uint32_t p, double maxmem) {
  if (ncrypto::checkScryptParams(N, r, p, static_cast<uint64_t>(maxmem))) return 1;
  uint32_t err = ERR_peek_last_error();
  if (err != 0) {
    char buf[256];
    ERR_error_string_n(err, buf, sizeof(buf));
    ThrowNode("ERR_CRYPTO_INVALID_SCRYPT_PARAMS", std::string("Invalid scrypt params: ") + buf);
  } else {
    ThrowNode("ERR_CRYPTO_INVALID_SCRYPT_PARAMS");
  }
  ERR_clear_error();
  return 0;
}

EXPORT(oc_scrypt)
int oc_scrypt(const char* pass, size_t pass_len, const unsigned char* salt, size_t salt_len, uint32_t N, uint32_t r, uint32_t p, double maxmem, int length) {
  if (length == 0) {
    SetOut(nullptr, 0);
    return 1;
  }
  auto dp = ncrypto::scrypt({pass, pass_len}, {salt, salt_len}, N, r, p, static_cast<uint64_t>(maxmem), length);
  if (!dp) return 0;
  SetOut(std::move(dp));
  return 1;
}

EXPORT(oc_hkdf_check) int oc_hkdf_check(const EVP_MD* md, uint32_t length) { return ncrypto::checkHkdfLength(md, length) ? 1 : 0; }

EXPORT(oc_hkdf)
int oc_hkdf(const EVP_MD* md, const unsigned char* key, size_t key_len, const unsigned char* info, size_t info_len, const unsigned char* salt,
            size_t salt_len, uint32_t length) {
  auto dp = ncrypto::hkdf(md, {key, key_len}, {info, info_len}, {salt, salt_len}, length);
  if (!dp) return 0;
  SetOut(std::move(dp));
  return 1;
}

/** RandomPrimeTraits: AdditionalConfig's checks (-1 after recording the error), then DeriveBits and EncodeOutput. */
EXPORT(oc_random_prime)
int oc_random_prime(uint32_t size, int safe, const unsigned char* add, int add_len, const unsigned char* rem, int rem_len) {
  ncrypto::ClearErrorOnReturn clear_error;
  BignumPointer add_bn, rem_bn;
  if (add_len >= 0) {
    add_bn.reset(add, add_len);
    if (!add_bn) {
      ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "could not generate prime");
      return -1;
    }
  }
  if (rem_len >= 0) {
    rem_bn.reset(rem, rem_len);
    if (!rem_bn) {
      ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "could not generate prime");
      return -1;
    }
  }
  int bits = static_cast<int>(size);
  if (add_bn) {
    if (BignumPointer::GetBitCount(add_bn.get()) > bits) {
      ThrowNode("ERR_OUT_OF_RANGE", "invalid options.add");
      return -1;
    }
    if (rem_bn && add_bn <= rem_bn) {
      ThrowNode("ERR_OUT_OF_RANGE", "invalid options.rem");
      return -1;
    }
  }
  auto prime = BignumPointer::NewSecure();
  if (!prime.generate(BignumPointer::PrimeConfig{.bits = bits, .safe = safe != 0, .add = add_bn, .rem = rem_bn})) return 0;
  size_t length = prime.byteLength();
  auto out = DataPointer::Alloc(length);
  BignumPointer::EncodePaddedInto(prime.get(), static_cast<unsigned char*>(out.get()), length);
  SetOut(std::move(out));
  return 1;
}

/** CheckPrimeTraits: 1 or 0 for the answer, -1 when DeriveBits failed. */
EXPORT(oc_check_prime) int oc_check_prime(const unsigned char* candidate, size_t size, int checks) {
  BignumPointer bn(candidate, size);
  int ret = bn.isPrime(checks);
  return ret < 0 ? -1 : (ret != 0 ? 1 : 0);
}

// --- crypto_keys.cc ------------------------------------------------------------------------------

using ncrypto::ECGroupPointer;
using ncrypto::ECKeyPointer;
using ncrypto::ECPointPointer;
using ncrypto::EVPKeyCtxPointer;
using ncrypto::EVPKeyPointer;
using ncrypto::EVPMDCtxPointer;
using ncrypto::DHPointer;

namespace {

enum KeyType { kKeyTypeSecret = 0, kKeyTypePublic = 1, kKeyTypePrivate = 2 };

/** KeyObjectData for a public or private key; secret keys stay in the binding. */
struct KeyData {
  int type;
  EVPKeyPointer pkey;
};

KeyData* NewKey(int type, EVPKeyPointer&& pkey) { return new KeyData{type, std::move(pkey)}; }

/** addRefWithType: the same EVP_PKEY under another key type. */
KeyData* ShareKey(const KeyData* key, int type) {
  EVP_PKEY_up_ref(key->pkey.get());
  return new KeyData{type, EVPKeyPointer(key->pkey.get())};
}

/** Named values for the binding to set on a JS object: name, a type tag, the value, each NUL-ended. */
class Props {
 public:
  void str(const char* name, std::string_view value) { add(name, 's', std::string(value)); }
  void num(const char* name, double value) {
    char buf[64];
    snprintf(buf, sizeof(buf), "%.17g", value);
    add(name, 'n', buf);
  }
  /** Bytes, hex-encoded. */
  void bytes(const char* name, const unsigned char* data, size_t len) {
    static const char* const kHex = "0123456789abcdef";
    std::string hex;
    hex.reserve(len * 2);
    for (size_t i = 0; i < len; i++) {
      hex.push_back(kHex[data[i] >> 4]);
      hex.push_back(kHex[data[i] & 15]);
    }
    add(name, 'x', hex);
  }
  void bignum(const char* name, const BIGNUM* bn, int size = 0) {
    if (size == 0) size = BignumPointer::GetByteCount(bn);
    auto buf = BignumPointer::EncodePadded(bn, size);
    bytes(name, static_cast<const unsigned char*>(buf.get()), buf.size());
  }
  void emit() { SetOut(text_); }

 private:
  void add(const char* name, char tag, const std::string& value) {
    text_ += name;
    text_.push_back('\0');
    text_.push_back(tag);
    text_ += value;
    text_.push_back('\0');
  }
  std::string text_;
};

using PKFormat = EVPKeyPointer::PKFormatType;
using PKEncoding = EVPKeyPointer::PKEncodingType;

EVPKeyPointer::PrivateKeyEncodingConfig PrivateConfig(int format, int type, const char* passphrase, int pass_len) {
  EVPKeyPointer::PrivateKeyEncodingConfig config(false, static_cast<PKFormat>(format), static_cast<PKEncoding>(type));
  if (pass_len >= 0) config.passphrase = DataPointer::Copy({passphrase, static_cast<size_t>(pass_len)});
  return config;
}

/** TryParsePrivateKey: the key, or null after recording ERR_MISSING_PASSPHRASE or the OpenSSL error. */
KeyData* TryParsePrivateKey(const EVPKeyPointer::PrivateKeyEncodingConfig& config, const ncrypto::Buffer<const unsigned char>& buffer) {
  auto res = EVPKeyPointer::TryParsePrivateKey(config, buffer);
  if (res) return NewKey(kKeyTypePrivate, std::move(res.value));
  if (res.error.value() == EVPKeyPointer::PKParseError::NEED_PASSPHRASE) {
    ThrowNode("ERR_MISSING_PASSPHRASE", "Passphrase required for encrypted key");
  } else {
    ThrowCrypto(res.openssl_error.value_or(0), "Failed to read private key");
  }
  return nullptr;
}

/** ECPointToBuffer into oc_out. */
bool ECPointToOut(const EC_GROUP* group, const EC_POINT* point, point_conversion_form_t form) {
  size_t len = EC_POINT_point2oct(group, point, form, nullptr, 0, nullptr);
  if (len == 0) {
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to get public key length");
    return false;
  }
  auto out = DataPointer::Alloc(len);
  len = EC_POINT_point2oct(group, point, form, static_cast<unsigned char*>(out.get()), len, nullptr);
  if (len == 0) {
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to get public key");
    return false;
  }
  SetOut(std::move(out));
  return true;
}

bool BioToOut(const ncrypto::BIOPointer& bio) {
  BUF_MEM* bptr = bio;
  if (!bptr) {
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Unable to create BUF_MEM pointer");
    return false;
  }
  SetOut(bptr->data, bptr->length);
  return true;
}

bool IsRawKeyId(int id) {
  switch (id) {
    case EVP_PKEY_ED25519:
    case EVP_PKEY_ED448:
    case EVP_PKEY_X25519:
    case EVP_PKEY_X448:
      return true;
    default:
      return false;
  }
}

}  // namespace

EXPORT(oc_key_free) void oc_key_free(KeyData* key) { delete key; }
EXPORT(oc_key_type) int oc_key_type(const KeyData* key) { return key->type; }
EXPORT(oc_key_share) KeyData* oc_key_share(const KeyData* key, int type) { return ShareKey(key, type); }
EXPORT(oc_key_id) int oc_key_id(const KeyData* key) { return key->pkey.id(); }

/** GetPrivateKeyFromJs's parse of bytes. */
EXPORT(oc_key_parse_private)
KeyData* oc_key_parse_private(const unsigned char* data, size_t len, int format, int type, const char* pass, int pass_len) {
  ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
  return TryParsePrivateKey(PrivateConfig(format, type, pass, pass_len), {data, len});
}

/** GetPublicOrPrivateKeyFromJs's parse of bytes: a public key, else a private one. */
EXPORT(oc_key_parse_public_or_private)
KeyData* oc_key_parse_public_or_private(const unsigned char* data, size_t len, int format, int type, const char* pass, int pass_len) {
  ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
  auto config = PrivateConfig(format, type, pass, pass_len);
  ncrypto::Buffer<const unsigned char> buffer{data, len};
  if (config.format == PKFormat::PEM) {
    auto res = EVPKeyPointer::TryParsePublicKeyPEM(buffer);
    if (res) return NewKey(kKeyTypePublic, std::move(res.value));
    if (res.error.value() == EVPKeyPointer::PKParseError::NOT_RECOGNIZED) return TryParsePrivateKey(config, buffer);
    ThrowCrypto(res.openssl_error.value_or(0), "Failed to read asymmetric key");
    return nullptr;
  }
  bool is_public;
  switch (config.type) {
    case PKEncoding::PKCS1:
      is_public = !EVPKeyPointer::IsRSAPrivateKey(buffer);
      break;
    case PKEncoding::SPKI:
      is_public = true;
      break;
    default:
      is_public = false;
  }
  if (is_public) {
    auto res = EVPKeyPointer::TryParsePublicKey(config, buffer);
    if (res) return NewKey(kKeyTypePublic, std::move(res.value));
    ThrowCrypto(res.openssl_error.value_or(0), "Failed to read asymmetric key");
    return nullptr;
  }
  return TryParsePrivateKey(config, buffer);
}

/** ToEncodedPublicKey for PEM, DER, and RAW_PUBLIC. 1 with the bytes in oc_out; 0 after recording the error. */
EXPORT(oc_key_export_public) int oc_key_export_public(const KeyData* key, int format, int type, int ec_point_form) {
  const auto& pkey = key->pkey;
  if (static_cast<PKFormat>(format) == PKFormat::RAW_PUBLIC) {
    if (pkey.id() == EVP_PKEY_EC) {
      const EC_KEY* ec_key = pkey;
      return ECPointToOut(ECKeyPointer::GetGroup(ec_key), ECKeyPointer::GetPublicKey(ec_key), static_cast<point_conversion_form_t>(ec_point_form)) ? 1 : 0;
    }
    if (!IsRawKeyId(pkey.id())) {
      ThrowNode("ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS");
      return 0;
    }
    auto raw = pkey.rawPublicKey();
    if (!raw) {
      ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to get raw public key");
      return 0;
    }
    SetOut(std::move(raw));
    return 1;
  }
  EVPKeyPointer::PublicKeyEncodingConfig config(false, static_cast<PKFormat>(format), static_cast<PKEncoding>(type));
  auto res = pkey.writePublicKey(config);
  if (!res) {
    ThrowCrypto(res.openssl_error.value_or(0), "Failed to encode public key");
    return 0;
  }
  return BioToOut(res.value) ? 1 : 0;
}

/** ToEncodedPrivateKey for PEM, DER, RAW_PRIVATE, and RAW_SEED; `cipher` null for none. */
EXPORT(oc_key_export_private)
int oc_key_export_private(const KeyData* key, int format, int type, const char* cipher, const char* pass, int pass_len) {
  const auto& pkey = key->pkey;
  auto fmt = static_cast<PKFormat>(format);
  if (fmt == PKFormat::RAW_PRIVATE) {
    if (pkey.id() == EVP_PKEY_EC) {
      const EC_KEY* ec_key = pkey;
      const BIGNUM* private_key = ECKeyPointer::GetPrivateKey(ec_key);
      auto order = BignumPointer::New();
      EC_GROUP_get_order(ECKeyPointer::GetGroup(ec_key), order.get(), nullptr);
      auto buf = BignumPointer::EncodePadded(private_key, order.byteLength());
      if (!buf) {
        ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to export EC private key");
        return 0;
      }
      SetOut(std::move(buf));
      return 1;
    }
    if (!IsRawKeyId(pkey.id())) {
      ThrowNode("ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS");
      return 0;
    }
    auto raw = pkey.rawPrivateKey();
    if (!raw) {
      ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to get raw private key");
      return 0;
    }
    SetOut(std::move(raw));
    return 1;
  }
  if (fmt == PKFormat::RAW_SEED) {
    ThrowNode("ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS");
    return 0;
  }
  auto config = PrivateConfig(format, type, pass, pass_len);
  if (cipher != nullptr) {
    config.cipher = ncrypto::getCipherByName(cipher);
    if (config.cipher == nullptr) {
      ThrowNode("ERR_CRYPTO_UNKNOWN_CIPHER");
      return 0;
    }
  }
  auto res = pkey.writePrivateKey(config);
  if (!res) {
    ThrowCrypto(res.openssl_error.value_or(0), "Failed to encode private key");
    return 0;
  }
  return BioToOut(res.value) ? 1 : 0;
}

/** ExportJWKAsymmetricKey: 1 with Props in oc_out; 0 after recording the error. */
EXPORT(oc_key_export_jwk) int oc_key_export_jwk(const KeyData* key, int handle_rsa_pss) {
  const auto& pkey = key->pkey;
  Props props;
  switch (pkey.id()) {
    case EVP_PKEY_RSA_PSS:
      if (!handle_rsa_pss) break;
      [[fallthrough]];
    case EVP_PKEY_RSA: {
      const ncrypto::Rsa rsa = pkey;
      if (!rsa) return 0;
      props.str("kty", "RSA");
      auto pub_key = rsa.getPublicKey();
      props.bignum("n", pub_key.n);
      props.bignum("e", pub_key.e);
      if (key->type == kKeyTypePrivate) {
        auto pvt_key = rsa.getPrivateKey();
        props.bignum("d", pub_key.d);
        props.bignum("p", pvt_key.p);
        props.bignum("q", pvt_key.q);
        props.bignum("dp", pvt_key.dp);
        props.bignum("dq", pvt_key.dq);
        props.bignum("qi", pvt_key.qi);
      }
      props.emit();
      return 1;
    }
    case EVP_PKEY_EC: {
      const EC_KEY* ec = pkey;
      const auto pub = ECKeyPointer::GetPublicKey(ec);
      const auto group = ECKeyPointer::GetGroup(ec);
      int degree_bits = EC_GROUP_get_degree(group);
      int degree_bytes = (degree_bits / CHAR_BIT) + (7 + (degree_bits % CHAR_BIT)) / 8;
      auto x = BignumPointer::New();
      auto y = BignumPointer::New();
      if (!EC_POINT_get_affine_coordinates(group, pub, x.get(), y.get(), nullptr)) {
        ThrowCrypto(ERR_get_error(), "Failed to get elliptic-curve point coordinates");
        return 0;
      }
      props.str("kty", "EC");
      props.bignum("x", x.get(), degree_bytes);
      props.bignum("y", y.get(), degree_bytes);
      const int nid = EC_GROUP_get_curve_name(group);
      const char* crv = nullptr;
      switch (nid) {
        case NID_X9_62_prime256v1: crv = "P-256"; break;
        case NID_secp256k1: crv = "secp256k1"; break;
        case NID_secp384r1: crv = "P-384"; break;
        case NID_secp521r1: crv = "P-521"; break;
        default:
          ThrowNode("ERR_CRYPTO_JWK_UNSUPPORTED_CURVE", std::string("Unsupported JWK EC curve: ") + OBJ_nid2sn(nid) + ".");
          return 0;
      }
      props.str("crv", crv);
      if (key->type == kKeyTypePrivate) props.bignum("d", ECKeyPointer::GetPrivateKey(ec), degree_bytes);
      props.emit();
      return 1;
    }
    case EVP_PKEY_ED25519:
    case EVP_PKEY_ED448:
    case EVP_PKEY_X25519:
    case EVP_PKEY_X448: {
      const char* curve = pkey.id() == EVP_PKEY_ED25519 ? "Ed25519" : pkey.id() == EVP_PKEY_ED448 ? "Ed448" : pkey.id() == EVP_PKEY_X25519 ? "X25519" : "X448";
      props.str("crv", curve);
      if (key->type == kKeyTypePrivate) {
        auto d = pkey.rawPrivateKey();
        if (!d) return 0;
        props.bytes("d", static_cast<const unsigned char*>(d.get()), d.size());
      }
      auto x = pkey.rawPublicKey();
      if (!x) return 0;
      props.bytes("x", static_cast<const unsigned char*>(x.get()), x.size());
      props.str("kty", "OKP");
      props.emit();
      return 1;
    }
  }
  ThrowNode("ERR_CRYPTO_JWK_UNSUPPORTED_KEY_TYPE");
  return 0;
}

namespace {
BignumPointer ToBN(const unsigned char* data, int len) { return len > 0 ? BignumPointer(data, len) : BignumPointer(BN_new()); }
}  // namespace

/**
 * ImportJWKRsaKey: `parts` holds (pointer, length) pairs for n, e, then d, p, q, dp, dq, qi when
 * `has_private`, each already base64url-decoded.
 */
EXPORT(oc_key_from_jwk_rsa) KeyData* oc_key_from_jwk_rsa(const int* parts, int has_private) {
  auto bn = [&](int i) { return ToBN(reinterpret_cast<const unsigned char*>(parts[i * 2]), parts[i * 2 + 1]); };
  ncrypto::RSAPointer rsa(RSA_new());
  ncrypto::Rsa rsa_view(rsa.get());
  if (!rsa_view.setPublicKey(bn(0), bn(1))) {
    ThrowNode("ERR_CRYPTO_INVALID_JWK", "Invalid JWK RSA key");
    return nullptr;
  }
  if (has_private) {
    if (!rsa_view.setPrivateKey(bn(2), bn(4), bn(3), bn(5), bn(6), bn(7))) {
      ThrowNode("ERR_CRYPTO_INVALID_JWK", "Invalid JWK RSA key");
      return nullptr;
    }
  }
  auto pkey = EVPKeyPointer::NewRSA(std::move(rsa));
  if (!pkey) {
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Unable to create key pointer");
    return nullptr;
  }
  return NewKey(has_private ? kKeyTypePrivate : kKeyTypePublic, std::move(pkey));
}

/** ImportJWKEcKey; `d_len` -1 for a public key. */
EXPORT(oc_key_from_jwk_ec)
KeyData* oc_key_from_jwk_ec(const char* curve, const unsigned char* x, int x_len, const unsigned char* y, int y_len, const unsigned char* d, int d_len) {
  int nid = ncrypto::Ec::GetCurveIdFromName(curve);
  if (nid == NID_undef) {
    ThrowNode("ERR_CRYPTO_INVALID_CURVE");
    return nullptr;
  }
  auto ec = ECKeyPointer::NewByCurveName(nid);
  if (!ec || !ec.setPublicKeyRaw(ToBN(x, x_len), ToBN(y, y_len))) {
    ThrowNode("ERR_CRYPTO_INVALID_JWK", "Invalid JWK EC key");
    return nullptr;
  }
  if (d_len >= 0 && !ec.setPrivateKey(ToBN(d, d_len))) {
    ThrowNode("ERR_CRYPTO_INVALID_JWK", "Invalid JWK EC key");
    return nullptr;
  }
  auto pkey = EVPKeyPointer::New();
  pkey.set(ec);
  return NewKey(d_len >= 0 ? kKeyTypePrivate : kKeyTypePublic, std::move(pkey));
}

/** GetAsymmetricKeyDetail: 1 with Props in oc_out; 0 after recording the error. */
EXPORT(oc_key_detail) int oc_key_detail(const KeyData* key) {
  const auto& pkey = key->pkey;
  Props props;
  switch (pkey.id()) {
    case EVP_PKEY_RSA:
    case EVP_PKEY_RSA2:
    case EVP_PKEY_RSA_PSS: {
      const ncrypto::Rsa rsa = pkey;
      if (!rsa) return 0;
      auto pub_key = rsa.getPublicKey();
      props.num("modulusLength", BignumPointer::GetBitCount(pub_key.n));
      props.bignum("publicExponent", pub_key.e);
      if (pkey.id() == EVP_PKEY_RSA_PSS) {
        auto maybe_params = rsa.getPssParams();
        if (maybe_params.has_value()) {
          auto& params = maybe_params.value();
          props.str("hashAlgorithm", params.digest);
          if (params.mgf1_digest.has_value()) props.str("mgf1HashAlgorithm", params.mgf1_digest.value());
          props.num("saltLength", static_cast<double>(params.salt_length));
        }
      }
      break;
    }
    case EVP_PKEY_DSA: {
      ncrypto::Dsa dsa = pkey;
      if (!dsa) return 0;
      props.num("modulusLength", static_cast<double>(dsa.getModulusLength()));
      props.num("divisorLength", static_cast<double>(dsa.getDivisorLength()));
      break;
    }
    case EVP_PKEY_EC: {
      const EC_KEY* ec = pkey;
      props.str("namedCurve", OBJ_nid2sn(EC_GROUP_get_curve_name(ECKeyPointer::GetGroup(ec))));
      break;
    }
    case EVP_PKEY_DH:
      break;
    default:
      ThrowNode("ERR_CRYPTO_INVALID_KEYTYPE");
      return 0;
  }
  props.emit();
  return 1;
}

EXPORT(oc_key_check_ec) int oc_key_check_ec(const KeyData* key) {
  ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
  EVPKeyCtxPointer ctx = key->pkey.newCtx();
  return (key->type == kKeyTypePrivate ? ctx.privateCheck() : ctx.publicCheck()) ? 1 : 0;
}

/** Equals: 1, 0, or -2 for EVP_PKEY_eq's "cannot compare". */
EXPORT(oc_key_equals) int oc_key_equals(const KeyData* a, const KeyData* b) {
  int ok = EVP_PKEY_eq(a->pkey.get(), b->pkey.get());
  if (ok == -2) return -2;
  return ok == 1 ? 1 : 0;
}

/** RawPublicKey/RawPrivateKey for Ed/X keys: 1 with oc_out; 0 after recording the error. */
EXPORT(oc_key_raw) int oc_key_raw(const KeyData* key, int private_part) {
  const auto& pkey = key->pkey;
  if (!IsRawKeyId(pkey.id())) {
    ThrowNode("ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS");
    return 0;
  }
  auto raw = private_part ? pkey.rawPrivateKey() : pkey.rawPublicKey();
  if (!raw) {
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", private_part ? "Failed to get raw private key" : "Failed to get raw public key");
    return 0;
  }
  SetOut(std::move(raw));
  return 1;
}

/** ExportECPublicRaw / ExportECPrivateRaw. */
EXPORT(oc_key_ec_raw) int oc_key_ec_raw(const KeyData* key, int private_part, int form) {
  const auto& pkey = key->pkey;
  if (pkey.id() != EVP_PKEY_EC) {
    ThrowNode("ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS");
    return 0;
  }
  return private_part ? oc_key_export_private(key, static_cast<int>(PKFormat::RAW_PRIVATE), 0, nullptr, nullptr, -1)
                      : oc_key_export_public(key, static_cast<int>(PKFormat::RAW_PUBLIC), 0, form);
}

/** InitECRaw: a public key from a point; null for `false`, with an error recorded only for a bad curve. */
EXPORT(oc_key_init_ec_raw) KeyData* oc_key_init_ec_raw(const char* name, const unsigned char* data, size_t len) {
  ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
  int id = ncrypto::Ec::GetCurveIdFromName(name);
  if (id == NID_undef) {
    ThrowNode("ERR_CRYPTO_INVALID_CURVE");
    return nullptr;
  }
  auto eckey = ECKeyPointer::NewByCurveName(id);
  if (!eckey) return nullptr;
  const auto group = eckey.getGroup();
  auto pub = ECPointPointer::New(group);
  if (!pub || !pub.setFromBuffer({data, len}, group) || !eckey.setPublicKey(pub)) return nullptr;
  auto pkey = EVPKeyPointer::New();
  if (!pkey.assign(eckey)) return nullptr;
  eckey.release();
  return NewKey(kKeyTypePublic, std::move(pkey));
}

/** InitECPrivateRaw. */
EXPORT(oc_key_init_ec_private_raw) KeyData* oc_key_init_ec_private_raw(const char* name, const unsigned char* data, size_t len) {
  ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
  int nid = ncrypto::Ec::GetCurveIdFromName(name);
  if (nid == NID_undef) {
    ThrowNode("ERR_CRYPTO_INVALID_CURVE");
    return nullptr;
  }
  auto eckey = ECKeyPointer::NewByCurveName(nid);
  if (!eckey) return nullptr;
  const auto group = eckey.getGroup();
  auto order = BignumPointer::New();
  EC_GROUP_get_order(group, order.get(), nullptr);
  if (len != order.byteLength()) return nullptr;
  BignumPointer priv_bn(data, len);
  if (!priv_bn || !eckey.setPrivateKey(priv_bn)) return nullptr;
  auto pub_point = ECPointPointer::New(group);
  if (!pub_point || !pub_point.mul(group, priv_bn.get())) return nullptr;
  if (!eckey.setPublicKey(pub_point)) return nullptr;
  auto pkey = EVPKeyPointer::New();
  if (!pkey.assign(eckey)) return nullptr;
  eckey.release();
  return NewKey(kKeyTypePrivate, std::move(pkey));
}

/** InitEDRaw: `id` one of EVP_PKEY_{ED,X}{25519,448}; null for `false`. */
EXPORT(oc_key_init_ed_raw) KeyData* oc_key_init_ed_raw(int id, const unsigned char* data, size_t len, int type) {
  ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
  if (!IsRawKeyId(id)) return nullptr;
  auto pkey = type == kKeyTypePrivate ? EVPKeyPointer::NewRawPrivate(id, {data, len}) : EVPKeyPointer::NewRawPublic(id, {data, len});
  if (!pkey) return nullptr;
  return NewKey(type, std::move(pkey));
}

/** WebCrypto's PKEY_SPKI_Export and PKEY_PKCS8_Export, and EC_Raw_Export: 1 OK, 0 FAILED, 2 INVALID_KEY_TYPE. */
EXPORT(oc_key_webcrypto_export) int oc_key_webcrypto_export(const KeyData* key, int format) {
  const auto& pkey = key->pkey;
  switch (format) {
    case 0: {  // raw
      const EC_KEY* ec_key = pkey;
      if (ec_key == nullptr) {
        auto data = key->type == kKeyTypePrivate ? pkey.rawPrivateKey() : pkey.rawPublicKey();
        if (!data) return 2;
        SetOut(std::move(data));
        return 1;
      }
      if (key->type != kKeyTypePublic) return 2;
      return ECPointToOut(ECKeyPointer::GetGroup(ec_key), ECKeyPointer::GetPublicKey(ec_key), POINT_CONVERSION_UNCOMPRESSED) ? 1 : 0;
    }
    case 1: {  // pkcs8
      if (key->type != kKeyTypePrivate) return 2;
      auto bio = ncrypto::BIOPointer::NewMem();
      ncrypto::PKCS8Pointer p8inf(EVP_PKEY2PKCS8(pkey.get()));
      if (!i2d_PKCS8_PRIV_KEY_INFO_bio(bio.get(), p8inf.get())) return 0;
      return BioToOut(bio) ? 1 : 0;
    }
    case 2: {  // spki
      if (key->type != kKeyTypePublic) return 2;
      if (pkey.id() == EVP_PKEY_EC) {
        // ECKeyExportTraits re-encodes the point uncompressed first.
        const auto group = ECKeyPointer::GetGroup(pkey);
        const auto point = ECKeyPointer::GetPublicKey(pkey);
        const size_t need = EC_POINT_point2oct(group, point, POINT_CONVERSION_UNCOMPRESSED, nullptr, 0, nullptr);
        if (need == 0) return 0;
        auto data = DataPointer::Alloc(need);
        if (EC_POINT_point2oct(group, point, POINT_CONVERSION_UNCOMPRESSED, static_cast<unsigned char*>(data.get()), need, nullptr) == 0) return 0;
        auto ec = ECKeyPointer::New(group);
        auto uncompressed = ECPointPointer::New(group);
        uncompressed.setFromBuffer({static_cast<const unsigned char*>(data.get()), data.size()}, group);
        ec.setPublicKey(uncompressed);
        auto copy = EVPKeyPointer::New();
        copy.set(ec);
        auto bio = copy.derPublicKey();
        if (!bio) return 0;
        return BioToOut(bio) ? 1 : 0;
      }
      auto bio = pkey.derPublicKey();
      if (!bio) return 0;
      return BioToOut(bio) ? 1 : 0;
    }
  }
  return 0;
}

// --- crypto_keygen.cc, crypto_rsa.cc, crypto_ec.cc, crypto_dh.cc, crypto_dsa.cc ---------------------

namespace {
/** KeyPairGenTraits::DoKeyGen over a set-up context: the private key, or null. */
KeyData* KeyGen(EVPKeyCtxPointer&& ctx) {
  if (!ctx) return nullptr;
  EVP_PKEY* pkey = nullptr;
  if (!EVP_PKEY_keygen(ctx.get(), &pkey)) return nullptr;
  return NewKey(kKeyTypePrivate, EVPKeyPointer(pkey));
}
}  // namespace

/** RsaKeyGenTraits::Setup and DoKeyGen; `md`/`mgf1_md` null and `saltlen` -1 when not given. */
EXPORT(oc_keygen_rsa)
KeyData* oc_keygen_rsa(int pss, uint32_t modulus_bits, uint32_t exponent, const EVP_MD* md_ptr, const EVP_MD* mgf1_ptr, int saltlen) {
  auto ctx = EVPKeyCtxPointer::NewFromID(pss ? EVP_PKEY_RSA_PSS : EVP_PKEY_RSA);
  if (!ctx.initForKeygen() || !ctx.setRsaKeygenBits(modulus_bits)) return nullptr;
  if (exponent != EVPKeyCtxPointer::kDefaultRsaExponent) {
    auto bn = BignumPointer::New();
    if (!bn.setWord(exponent) || !ctx.setRsaKeygenPubExp(std::move(bn))) return nullptr;
  }
  if (pss) {
    ncrypto::Digest md(md_ptr);
    ncrypto::Digest mgf1_md(mgf1_ptr);
    if (md && !ctx.setRsaPssKeygenMd(md)) return nullptr;
    if (!mgf1_md && md) mgf1_md = md;
    if (mgf1_md && !ctx.setRsaPssKeygenMgf1Md(mgf1_md)) return nullptr;
    if (saltlen < 0 && md) saltlen = static_cast<int>(md.size());
    if (saltlen >= 0 && !ctx.setRsaPssSaltlen(saltlen)) return nullptr;
  }
  return KeyGen(std::move(ctx));
}

/** EcKeyGenTraits::AdditionalConfig's curve lookup: the nid, or NID_undef (0). */
EXPORT(oc_curve_id) int oc_curve_id(const char* name) { return ncrypto::Ec::GetCurveIdFromName(name); }

EXPORT(oc_keygen_ec) KeyData* oc_keygen_ec(int curve_nid, int param_encoding) {
  EVPKeyCtxPointer key_ctx;
  if (IsRawKeyId(curve_nid)) {
    key_ctx = EVPKeyCtxPointer::NewFromID(curve_nid);
  } else {
    auto param_ctx = EVPKeyCtxPointer::NewFromID(EVP_PKEY_EC);
    if (!param_ctx.initForParamgen() || !param_ctx.setEcParameters(curve_nid, param_encoding)) return nullptr;
    auto key_params = param_ctx.paramgen();
    if (!key_params) return nullptr;
    key_ctx = key_params.newCtx();
  }
  if (!key_ctx.initForKeygen()) return nullptr;
  return KeyGen(std::move(key_ctx));
}

EXPORT(oc_keygen_nid) KeyData* oc_keygen_nid(int id) {
  auto ctx = EVPKeyCtxPointer::NewFromID(id);
  if (!ctx || !ctx.initForKeygen()) return nullptr;
  return KeyGen(std::move(ctx));
}

EXPORT(oc_keygen_dsa) KeyData* oc_keygen_dsa(uint32_t modulus_bits, int divisor_bits) {
  auto param_ctx = EVPKeyCtxPointer::NewFromID(EVP_PKEY_DSA);
  if (!param_ctx || !param_ctx.initForParamgen() ||
      !param_ctx.setDsaParameters(modulus_bits, divisor_bits != -1 ? std::optional<int>(divisor_bits) : std::nullopt))
    return nullptr;
  auto key_params = param_ctx.paramgen();
  if (!key_params) return nullptr;
  EVPKeyCtxPointer key_ctx = key_params.newCtx();
  if (!key_ctx.initForKeygen()) return nullptr;
  return KeyGen(std::move(key_ctx));
}

/** DhKeyGenTraits: a named group (`group` non-null), a prime (`prime_len` >= 0), or a prime size. */
EXPORT(oc_dh_group_exists) int oc_dh_group_exists(const char* group) { return DHPointer::FindGroup(group) ? 1 : 0; }

EXPORT(oc_keygen_dh)
KeyData* oc_keygen_dh(const char* group, const unsigned char* prime, int prime_len, int prime_size, int generator) {
  EVPKeyPointer key_params;
  if (group != nullptr || prime_len >= 0) {
    auto p = group != nullptr ? DHPointer::FindGroup(group) : BignumPointer(prime, prime_len);
    auto bn_g = BignumPointer::New();
    if (!p || !bn_g || !bn_g.setWord(group != nullptr ? 2 : generator)) return nullptr;
    auto dh = DHPointer::New(std::move(p), std::move(bn_g));
    if (!dh) return nullptr;
    key_params = EVPKeyPointer::NewDH(std::move(dh));
  } else {
    auto param_ctx = EVPKeyCtxPointer::NewFromID(EVP_PKEY_DH);
    if (!param_ctx.initForParamgen() || !param_ctx.setDhParameters(prime_size, generator)) return nullptr;
    key_params = param_ctx.paramgen();
  }
  if (!key_params) return nullptr;
  EVPKeyCtxPointer ctx = key_params.newCtx();
  if (!ctx.initForKeygen()) return nullptr;
  return KeyGen(std::move(ctx));
}

/** getCurves: names NUL-separated in oc_out. */
EXPORT(oc_get_curves) void oc_get_curves() {
  std::string names;
  ncrypto::Ec::GetCurves([&](std::string_view curve) -> bool {
    names += curve;
    names.push_back('\0');
    return true;
  });
  SetOut(names);
}

// --- crypto_sig.cc -------------------------------------------------------------------------------

namespace {
enum class SignError { Ok, UnknownDigest, Init, NotInitialised, Update, PrivateKey, PublicKey, MalformedSignature, ContextUnsupported };

/** CheckThrow. */
void CheckThrow(SignError error) {
  switch (error) {
    case SignError::UnknownDigest:
      return ThrowNode("ERR_CRYPTO_INVALID_DIGEST");
    case SignError::NotInitialised:
      return ThrowNode("ERR_CRYPTO_INVALID_STATE", "Not initialised");
    case SignError::MalformedSignature:
      return ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Malformed signature");
    case SignError::ContextUnsupported:
      return ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Context parameter is unsupported");
    case SignError::Init:
    case SignError::Update:
    case SignError::PrivateKey:
    case SignError::PublicKey: {
      unsigned long err = ERR_get_error();
      if (err) return ThrowCrypto(err);
      switch (error) {
        case SignError::Init:
          return ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "EVP_SignInit_ex failed");
        case SignError::Update:
          return ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "EVP_SignUpdate failed");
        case SignError::PrivateKey:
          return ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "PEM_read_bio_PrivateKey failed");
        default:
          return ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "PEM_read_bio_PUBKEY failed");
      }
    }
    case SignError::Ok:
      return;
  }
}

constexpr int kNoSaltLength = INT_MIN;
std::optional<int> SaltLen(int salt_len) { return salt_len == kNoSaltLength ? std::nullopt : std::optional<int>(salt_len); }

bool ApplyRSAOptions(const EVPKeyPointer& pkey, EVP_PKEY_CTX* pkctx, int padding, std::optional<int> salt_len) {
  if (pkey.isRsaVariant()) return EVPKeyCtxPointer::setRsaPadding(pkctx, padding, salt_len);
  return true;
}

constexpr uint32_t kNoDsaSignature = static_cast<uint32_t>(-1);

DataPointer ConvertSignatureToP1363(const EVPKeyPointer& pkey, DataPointer&& signature) {
  uint32_t n = pkey.getBytesOfRS().value_or(kNoDsaSignature);
  if (n == kNoDsaSignature) return std::move(signature);
  auto buf = DataPointer::Alloc(2 * n);
  if (!ncrypto::extractP1363({static_cast<const unsigned char*>(signature.get()), signature.size()}, static_cast<unsigned char*>(buf.get()), n))
    return std::move(signature);
  return buf;
}

/** ConvertSignatureToDER; an empty pointer for a malformed signature. */
DataPointer ConvertSignatureToDER(const EVPKeyPointer& pkey, const unsigned char* sig, size_t len, bool* ok) {
  *ok = true;
  unsigned int n = pkey.getBytesOfRS().value_or(kNoDsaSignature);
  if (n == kNoDsaSignature) return DataPointer::Copy({sig, len});
  if (len != 2 * n) {
    *ok = false;
    return {};
  }
  auto asn1_sig = ncrypto::ECDSASigPointer::New();
  BignumPointer r(sig, n);
  BignumPointer s(sig + n, n);
  asn1_sig.setParams(std::move(r), std::move(s));
  auto buf = asn1_sig.encode();
  if (buf.len <= 0) {
    *ok = false;
    return {};
  }
  return DataPointer(buf.data, buf.len);
}

bool SupportsContextString(const EVPKeyPointer& key) { return key.id() == EVP_PKEY_ED25519 || key.id() == EVP_PKEY_ED448; }

/** SignBase: the digest context Sign and Verify feed. */
struct SignBase {
  EVPMDCtxPointer mdctx_;
};
}  // namespace

EXPORT(oc_sign_new) SignBase* oc_sign_new() { return new SignBase(); }
EXPORT(oc_sign_free) void oc_sign_free(SignBase* sign) { delete sign; }

/** SignBase::Init then CheckThrow: 1 OK, 0 thrown. */
EXPORT(oc_sign_init) int oc_sign_init(SignBase* sign, const char* digest) {
  auto md = ncrypto::Digest::FromName(digest);
  if (!md) {
    CheckThrow(SignError::UnknownDigest);
    return 0;
  }
  sign->mdctx_ = EVPMDCtxPointer::New();
  if (!sign->mdctx_.digestInit(md)) {
    sign->mdctx_.reset();
    CheckThrow(SignError::Init);
    return 0;
  }
  return 1;
}

EXPORT(oc_sign_update) int oc_sign_update(SignBase* sign, const void* data, size_t len) {
  if (len > INT_MAX) {
    ThrowNode("ERR_OUT_OF_RANGE", "data is too long");
    return 0;
  }
  if (!sign->mdctx_) {
    CheckThrow(SignError::NotInitialised);
    return 0;
  }
  if (!sign->mdctx_.digestUpdate({data, len})) {
    CheckThrow(SignError::Update);
    return 0;
  }
  return 1;
}

/**
 * Sign::SignFinal: 1 with the signature in oc_out, 0 thrown. `padding` INT_MIN for the key's
 * default, `salt_len` INT_MIN for none, `dsa_enc` 0 DER or 1 P1363.
 */
EXPORT(oc_sign_final) int oc_sign_final(SignBase* sign, const KeyData* key, int padding, int salt_len, int dsa_enc) {
  ncrypto::ClearErrorOnReturn clear_error_on_return;
  const auto& pkey = key->pkey;
  if (pkey.isOneShotVariant()) {
    ThrowNode("ERR_CRYPTO_UNSUPPORTED_OPERATION");
    return 0;
  }
  if (padding == INT_MIN) padding = pkey.getDefaultSignPadding();
  if (dsa_enc < 0 || dsa_enc > 1) {
    ThrowNode("ERR_OUT_OF_RANGE", "invalid signature encoding");
    return 0;
  }
  if (!sign->mdctx_) {
    CheckThrow(SignError::NotInitialised);
    return 0;
  }
  EVPMDCtxPointer mdctx = std::move(sign->mdctx_);
  if (!pkey.validateDsaParameters()) {
    CheckThrow(SignError::PrivateKey);
    return 0;
  }
  auto data = mdctx.digestFinal(mdctx.getExpectedSize());
  if (!data) {
    CheckThrow(SignError::PrivateKey);
    return 0;
  }
  auto sig = DataPointer::Alloc(pkey.size());
  ncrypto::Buffer<unsigned char> sig_buf{static_cast<unsigned char*>(sig.get()), pkey.size()};
  EVPKeyCtxPointer pkctx = pkey.newCtx();
  if (!(pkctx.initForSign() > 0 && ApplyRSAOptions(pkey, pkctx.get(), padding, SaltLen(salt_len)) && pkctx.setSignatureMd(mdctx) &&
        pkctx.signInto(data, &sig_buf))) {
    CheckThrow(SignError::PrivateKey);
    return 0;
  }
  sig = sig.resize(sig_buf.len);
  if (dsa_enc == 1) sig = ConvertSignatureToP1363(pkey, std::move(sig));
  SetOut(std::move(sig));
  return 1;
}

/** Verify::VerifyFinal: 1/0 for the answer, -1 thrown. */
EXPORT(oc_verify_final) int oc_verify_final(SignBase* sign, const KeyData* key, const unsigned char* sig, size_t sig_len, int padding, int salt_len, int dsa_enc) {
  ncrypto::ClearErrorOnReturn clear_error_on_return;
  const auto& pkey = key->pkey;
  if (pkey.isOneShotVariant()) {
    ThrowNode("ERR_CRYPTO_UNSUPPORTED_OPERATION");
    return -1;
  }
  if (sig_len > INT_MAX) {
    ThrowNode("ERR_OUT_OF_RANGE", "buffer is too big");
    return -1;
  }
  if (padding == INT_MIN) padding = pkey.getDefaultSignPadding();
  if (dsa_enc < 0 || dsa_enc > 1) {
    ThrowNode("ERR_OUT_OF_RANGE", "invalid signature encoding");
    return -1;
  }
  DataPointer signature;
  if (dsa_enc == 1) {
    bool ok;
    signature = ConvertSignatureToDER(pkey, sig, sig_len, &ok);
    if (!ok) {
      CheckThrow(SignError::MalformedSignature);
      return -1;
    }
  } else {
    signature = DataPointer::Copy({sig, sig_len});
  }
  if (!sign->mdctx_) {
    CheckThrow(SignError::NotInitialised);
    return -1;
  }
  EVPMDCtxPointer mdctx = std::move(sign->mdctx_);
  auto data = mdctx.digestFinal(mdctx.getExpectedSize());
  if (!data) {
    CheckThrow(SignError::PublicKey);
    return -1;
  }
  bool verify_result = false;
  EVPKeyCtxPointer pkctx = pkey.newCtx();
  if (pkctx) {
    const int init_ret = pkctx.initForVerify();
    if (init_ret == -2) {
      CheckThrow(SignError::PublicKey);
      return -1;
    }
    if (init_ret > 0 && ApplyRSAOptions(pkey, pkctx.get(), padding, SaltLen(salt_len)) && pkctx.setSignatureMd(mdctx)) {
      verify_result = pkctx.verify({static_cast<const unsigned char*>(signature.get()), signature.size()}, data);
    }
  }
  return verify_result ? 1 : 0;
}

/** SignTraits::AdditionalConfig's P1363 conversion of a signature to verify: 1 with DER in oc_out, 0 malformed. */
EXPORT(oc_sig_to_der) int oc_sig_to_der(const KeyData* key, const unsigned char* sig, size_t len) {
  if (!(key->pkey.isSigVariant())) {
    SetOut(sig, len);
    return 1;
  }
  bool ok;
  auto der = ConvertSignatureToDER(key->pkey, sig, len, &ok);
  if (!ok) {
    SetOut(nullptr, 0);
    return 1;  // An empty signature, which fails to verify, as Node's empty ByteSource does.
  }
  SetOut(std::move(der));
  return 1;
}

/**
 * SignTraits::DeriveBits. `mode` 0 sign (signature in oc_out), 1 verify (returns 1/0). `md` null for
 * the key's default; `padding`/`salt_len` INT_MIN when not given; `context` length -1 for none.
 * Returns -1 on failure; with `can_throw` the error is recorded as CheckThrow would.
 */
EXPORT(oc_sign_job)
int oc_sign_job(const KeyData* key, int mode, const unsigned char* data, size_t data_len, const EVP_MD* md, int padding, int salt_len, int dsa_enc,
                const unsigned char* context, int context_len, const unsigned char* sig, size_t sig_len, int can_throw) {
  auto mdctx = EVPMDCtxPointer::New();
  if (!mdctx) return -1;
  const auto& pkey = key->pkey;
  bool has_context = context_len > 0;
  if (has_context && !SupportsContextString(pkey)) {
    if (can_throw) CheckThrow(SignError::ContextUnsupported);
    return -1;
  }
  ncrypto::Digest digest(md);
  std::optional<EVP_PKEY_CTX*> ctx;
  if (has_context) {
    ncrypto::Buffer<const unsigned char> context_buf{context, static_cast<size_t>(context_len)};
    ctx = mode == 0 ? mdctx.signInitWithContext(pkey, digest, context_buf) : mdctx.verifyInitWithContext(pkey, digest, context_buf);
  } else {
    ctx = mode == 0 ? mdctx.signInit(pkey, digest) : mdctx.verifyInit(pkey, digest);
  }
  if (!ctx.has_value()) {
    if (can_throw) CheckThrow(SignError::Init);
    return -1;
  }
  if (padding == INT_MIN) padding = pkey.getDefaultSignPadding();
  if (!ApplyRSAOptions(pkey, *ctx, padding, SaltLen(salt_len))) {
    if (can_throw) CheckThrow(SignError::PrivateKey);
    return -1;
  }
  if (mode == 0) {
    auto out = pkey.isOneShotVariant() ? mdctx.signOneShot({data, data_len}) : mdctx.sign({data, data_len});
    if (!out) {
      if (can_throw) CheckThrow(SignError::PrivateKey);
      return -1;
    }
    if (!pkey.isOneShotVariant() && pkey.isSigVariant() && dsa_enc == 1) out = ConvertSignatureToP1363(pkey, std::move(out));
    SetOut(std::move(out));
    return 1;
  }
  return mdctx.verify({data, data_len}, {sig, sig_len}) ? 1 : 0;
}

// --- crypto_cipher.cc: PublicKeyCipher -----------------------------------------------------------

/**
 * PublicKeyCipher::Cipher: `op` 0 publicEncrypt, 1 privateDecrypt, 2 privateEncrypt, 3 publicDecrypt.
 * `md` null for none; `label_len` -1 for none. 1 with oc_out; 0 after recording the error.
 */
EXPORT(oc_pkey_cipher)
int oc_pkey_cipher(int op, const KeyData* key, const unsigned char* data, size_t len, uint32_t padding, const char* oaep_hash, const unsigned char* label,
                   int label_len) {
  ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
  const auto& pkey = key->pkey;
  if (len > INT_MAX) {
    ThrowNode("ERR_OUT_OF_RANGE", "buffer is too long");
    return 0;
  }
  if (op == 1 && padding == RSA_PKCS1_PADDING) {
    EVPKeyCtxPointer ctx = pkey.newCtx();
    if (!ctx.initForDecrypt()) {
      ThrowCrypto(ERR_get_error());
      return 0;
    }
    if (!ctx.setRsaImplicitRejection()) {
      ThrowNode("ERR_INVALID_ARG_VALUE", "RSA_PKCS1_PADDING is no longer supported for private decryption");
      return 0;
    }
  }
  ncrypto::Digest digest;
  if (oaep_hash != nullptr) {
    digest = ncrypto::Digest::FromName(oaep_hash);
    if (!digest) {
      ThrowNode("ERR_OSSL_EVP_INVALID_DIGEST");
      return 0;
    }
  }
  if (label_len > INT_MAX) {
    ThrowNode("ERR_OUT_OF_RANGE", "oaepLabel is too big");
    return 0;
  }
  const Cipher::CipherParams params{
      .padding = static_cast<int>(padding),
      .digest = digest,
      .label = {label, static_cast<size_t>(label_len < 0 ? 0 : label_len)},
  };
  ncrypto::Buffer<const void> in{data, len};
  DataPointer buf;
  switch (op) {
    case 0: buf = Cipher::encrypt(pkey, params, in); break;
    case 1: buf = Cipher::decrypt(pkey, params, in); break;
    case 2: buf = Cipher::sign(pkey, params, in); break;
    default: buf = Cipher::recover(pkey, params, in); break;
  }
  if (!buf) {
    ThrowCrypto(ERR_get_error());
    return 0;
  }
  SetOut(std::move(buf));
  return 1;
}

/** RSACipherTraits::DoCipher (RSA-OAEP): 1 OK with oc_out, 0 failed. */
EXPORT(oc_rsa_oaep) int oc_rsa_oaep(const KeyData* key, int decrypt, const EVP_MD* md, const unsigned char* label, int label_len, const unsigned char* data, size_t len) {
  const ncrypto::Rsa::CipherParams params{.padding = RSA_PKCS1_OAEP_PADDING, .digest = md, .label = {label, static_cast<size_t>(label_len < 0 ? 0 : label_len)}};
  auto out = decrypt ? ncrypto::Rsa::decrypt(key->pkey, params, {data, len}) : ncrypto::Rsa::encrypt(key->pkey, params, {data, len});
  if (!out) return 0;
  SetOut(std::move(out));
  return 1;
}

// --- crypto_ec.cc: ECDH, ECDHBitsJob; crypto_dh.cc: DiffieHellman, DHBitsJob ---------------------------

namespace {
struct ECDH {
  ECKeyPointer key_;
  const EC_GROUP* group_;
};

ECPointPointer BufferToPoint(const EC_GROUP* group, const unsigned char* data, size_t len) {
  if (len > INT_MAX) {
    ThrowNode("ERR_OUT_OF_RANGE", "buffer is too big");
    return {};
  }
  auto pub = ECPointPointer::New(group);
  if (!pub) {
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to allocate EC_POINT for a public key");
    return pub;
  }
  if (!pub.setFromBuffer({data, len}, group)) return {};
  return pub;
}
}  // namespace

EXPORT(oc_ecdh_new) ECDH* oc_ecdh_new(const char* curve) {
  ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
  int nid = OBJ_sn2nid(curve);
  if (nid == NID_undef) {
    ThrowNode("ERR_CRYPTO_INVALID_CURVE");
    return nullptr;
  }
  auto key = ECKeyPointer::NewByCurveName(nid);
  if (!key) {
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to create key using named curve");
    return nullptr;
  }
  auto* ecdh = new ECDH{std::move(key), nullptr};
  ecdh->group_ = ecdh->key_.getGroup();
  return ecdh;
}
EXPORT(oc_ecdh_free) void oc_ecdh_free(ECDH* ecdh) { delete ecdh; }

EXPORT(oc_ecdh_generate_keys) int oc_ecdh_generate_keys(ECDH* ecdh) {
  if (!ecdh->key_.generate()) {
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to generate key");
    return 0;
  }
  return 1;
}

/** ComputeSecret: 1 with oc_out, 0 thrown, 2 for the ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY string. */
EXPORT(oc_ecdh_compute_secret) int oc_ecdh_compute_secret(ECDH* ecdh, const unsigned char* data, size_t len) {
  ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
  {
    ncrypto::MarkPopErrorOnReturn mark;
    if (!ecdh->key_.checkKey()) {
      ThrowNode("ERR_CRYPTO_INVALID_KEYPAIR");
      return 0;
    }
  }
  auto pub = BufferToPoint(ecdh->group_, data, len);
  if (!pub) {
    if (g_error.kind != ErrorKind::None) return 0;
    return 2;
  }
  int field_size = EC_GROUP_get_degree(ecdh->group_);
  size_t out_len = (field_size + 7) / 8;
  auto out = DataPointer::Alloc(out_len);
  if (!ECDH_compute_key(out.get(), out_len, pub, ecdh->key_.get(), nullptr)) {
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to compute ECDH key");
    return 0;
  }
  SetOut(std::move(out));
  return 1;
}

EXPORT(oc_ecdh_get_public_key) int oc_ecdh_get_public_key(ECDH* ecdh, uint32_t form) {
  const auto pub = ecdh->key_.getPublicKey();
  if (pub == nullptr) {
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to get ECDH public key");
    return 0;
  }
  return ECPointToOut(ecdh->key_.getGroup(), pub, static_cast<point_conversion_form_t>(form)) ? 1 : 0;
}

EXPORT(oc_ecdh_get_private_key) int oc_ecdh_get_private_key(ECDH* ecdh) {
  auto b = ecdh->key_.getPrivateKey();
  if (b == nullptr) {
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to get ECDH private key");
    return 0;
  }
  SetOut(BignumPointer::EncodePadded(b, BignumPointer::GetByteCount(b)));
  return 1;
}

EXPORT(oc_ecdh_set_private_key) int oc_ecdh_set_private_key(ECDH* ecdh, const unsigned char* data, size_t len) {
  if (len > INT_MAX) {
    ThrowNode("ERR_OUT_OF_RANGE", "key is too big");
    return 0;
  }
  BignumPointer priv(data, len);
  if (!priv) {
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to convert Buffer to BN");
    return 0;
  }
  auto order = BignumPointer::New();
  if (priv < BignumPointer::One() || !EC_GROUP_get_order(ecdh->group_, order.get(), nullptr) || !(priv < order)) {
    ThrowNode("ERR_CRYPTO_INVALID_KEYTYPE", "Private key is not valid for specified curve.");
    return 0;
  }
  auto new_key = ecdh->key_.clone();
  bool result = new_key.setPrivateKey(priv);
  priv.reset();
  if (!result) {
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to convert BN to a private key");
    return 0;
  }
  ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
  auto priv_key = new_key.getPrivateKey();
  auto pub = ECPointPointer::New(ecdh->group_);
  if (!pub.mul(ecdh->group_, priv_key)) {
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to generate ECDH public key");
    return 0;
  }
  if (!new_key.setPublicKey(pub)) {
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to set generated public key");
    return 0;
  }
  ecdh->key_ = std::move(new_key);
  ecdh->group_ = ecdh->key_.getGroup();
  return 1;
}

EXPORT(oc_ecdh_set_public_key) int oc_ecdh_set_public_key(ECDH* ecdh, const unsigned char* data, size_t len) {
  ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
  auto pub = BufferToPoint(ecdh->group_, data, len);
  if (!pub) {
    if (g_error.kind != ErrorKind::None) return 0;
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to convert Buffer to EC_POINT");
    return 0;
  }
  if (!ecdh->key_.setPublicKey(pub)) {
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to set EC_POINT as the public key");
    return 0;
  }
  return 1;
}

/** ECDH::ConvertKey: 1 with oc_out, 0 thrown. */
EXPORT(oc_ecdh_convert_key) int oc_ecdh_convert_key(const unsigned char* data, size_t len, const char* curve, uint32_t form) {
  ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
  int nid = OBJ_sn2nid(curve);
  if (nid == NID_undef) {
    ThrowNode("ERR_CRYPTO_INVALID_CURVE");
    return 0;
  }
  auto group = ECGroupPointer::NewByCurveName(nid);
  if (!group) {
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to get EC_GROUP");
    return 0;
  }
  auto pub = BufferToPoint(group, data, len);
  if (!pub) {
    if (g_error.kind != ErrorKind::None) return 0;
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to convert Buffer to EC_POINT");
    return 0;
  }
  return ECPointToOut(group, pub, static_cast<point_conversion_form_t>(form)) ? 1 : 0;
}

/** ECDHBitsTraits::DeriveBits: 1 with oc_out, 0 failed. */
EXPORT(oc_ecdh_bits) int oc_ecdh_bits(const KeyData* pub_key, const KeyData* priv_key) {
  const auto& m_privkey = priv_key->pkey;
  const auto& m_pubkey = pub_key->pkey;
  switch (m_privkey.id()) {
    case EVP_PKEY_X25519:
    case EVP_PKEY_X448: {
      EVPKeyCtxPointer ctx = m_privkey.newCtx();
      if (!ctx.initForDerive(m_pubkey)) return 0;
      auto data = ctx.derive();
      if (!data) return 0;
      SetOut(std::move(data));
      return 1;
    }
    default: {
      const EC_KEY* private_key = m_privkey;
      const EC_KEY* public_key = m_pubkey;
      if (private_key == nullptr || public_key == nullptr) return 0;
      const auto group = ECKeyPointer::GetGroup(private_key);
      if (group == nullptr) return 0;
      const auto pub = ECKeyPointer::GetPublicKey(public_key);
      size_t len = (EC_GROUP_get_degree(group) + 7) / 8;
      auto buf = DataPointer::Alloc(len);
      if (ECDH_compute_key(buf.get(), len, pub, private_key, nullptr) <= 0) return 0;
      SetOut(std::move(buf));
      return 1;
    }
  }
}

namespace {
void ThrowBadGenerator(const char* message) {
  ERR_put_error(ERR_LIB_DH, 0, DH_R_BAD_GENERATOR, "node_crypto", 0);
  ThrowCrypto(ERR_get_error(), message);
}
}  // namespace

/** DiffieHellman::New with a prime size. */
EXPORT(oc_dh_new_size) DHPointer* oc_dh_new_size(int bits, int generator) {
  if (bits < 2) {
    ERR_put_error(ERR_LIB_DH, 0, DH_R_MODULUS_TOO_SMALL, "node_crypto", 0);
    ThrowCrypto(ERR_get_error(), "Invalid prime length");
    return nullptr;
  }
  if (generator < 2) {
    ThrowBadGenerator("Invalid generator");
    return nullptr;
  }
  auto dh = DHPointer::New(bits, generator);
  if (!dh) {
    ThrowNode("ERR_INVALID_ARG_VALUE", "Invalid DH parameters");
    return nullptr;
  }
  return new DHPointer(std::move(dh));
}

/** DiffieHellman::New with a prime, and a generator number (`gen_len` -1) or bytes. */
EXPORT(oc_dh_new_prime) DHPointer* oc_dh_new_prime(const unsigned char* prime, size_t prime_len, int generator, const unsigned char* gen, int gen_len) {
  if (prime_len > INT_MAX) {
    ThrowNode("ERR_OUT_OF_RANGE", "prime is too big");
    return nullptr;
  }
  BignumPointer bn_p(prime, prime_len);
  BignumPointer bn_g;
  if (!bn_p) {
    ThrowNode("ERR_INVALID_ARG_VALUE", "Invalid prime");
    return nullptr;
  }
  if (gen_len < 0) {
    if (generator < 2) {
      ThrowBadGenerator("Invalid generator");
      return nullptr;
    }
    bn_g = BignumPointer::New();
    if (!bn_g.setWord(generator)) {
      ThrowBadGenerator("Invalid generator");
      return nullptr;
    }
  } else {
    bn_g = BignumPointer(gen, gen_len);
    if (!bn_g || bn_g.getWord() < 2) {
      ThrowBadGenerator("Invalid generator");
      return nullptr;
    }
  }
  auto dh = DHPointer::New(std::move(bn_p), std::move(bn_g));
  if (!dh) {
    ThrowNode("ERR_INVALID_ARG_VALUE", "Invalid DH parameters");
    return nullptr;
  }
  return new DHPointer(std::move(dh));
}

EXPORT(oc_dh_new_group) DHPointer* oc_dh_new_group(const char* name) {
  auto dh = DHPointer::FromGroup(name);
  if (!dh) {
    ThrowNode("ERR_CRYPTO_UNKNOWN_DH_GROUP");
    return nullptr;
  }
  return new DHPointer(std::move(dh));
}
EXPORT(oc_dh_free) void oc_dh_free(DHPointer* dh) { delete dh; }

/** The DataPointer getters: `which` 0 generateKeys, 1 prime, 2 generator, 3 public, 4 private. */
EXPORT(oc_dh_get) int oc_dh_get(DHPointer* dh, int which) {
  DataPointer dp;
  switch (which) {
    case 0: dp = dh->generateKeys(); break;
    case 1: dp = dh->getPrime(); break;
    case 2: dp = dh->getGenerator(); break;
    case 3: dp = dh->getPublicKey(); break;
    default: dp = dh->getPrivateKey(); break;
  }
  if (!dp) {
    static const char* const kMessages[] = {"Key generation failed", "p is null", "g is null", "No public key - did you forget to generate one?",
                                            "No private key - did you forget to generate one?"};
    ThrowNode(which == 0 ? "ERR_CRYPTO_OPERATION_FAILED" : "ERR_CRYPTO_INVALID_STATE", kMessages[which]);
    return 0;
  }
  SetOut(std::move(dp));
  return 1;
}

EXPORT(oc_dh_compute_secret) int oc_dh_compute_secret(DHPointer* dh, const unsigned char* data, size_t len) {
  if (len > INT_MAX) {
    ThrowNode("ERR_OUT_OF_RANGE", "secret is too big");
    return 0;
  }
  BignumPointer key(data, len);
  switch (dh->checkPublicKey(key)) {
    case DHPointer::CheckPublicKeyResult::INVALID:
    case DHPointer::CheckPublicKeyResult::CHECK_FAILED:
      ThrowNode("ERR_CRYPTO_INVALID_KEYTYPE", "Unspecified validation error");
      return 0;
    case DHPointer::CheckPublicKeyResult::TOO_SMALL:
      ThrowNode("ERR_CRYPTO_INVALID_KEYLEN", "Supplied key is too small");
      return 0;
    case DHPointer::CheckPublicKeyResult::TOO_LARGE:
      ThrowNode("ERR_CRYPTO_INVALID_KEYLEN", "Supplied key is too large");
      return 0;
    case DHPointer::CheckPublicKeyResult::NONE:
      break;
  }
  SetOut(dh->computeSecret(key));
  return 1;
}

/** SetPublicKey (`private_part` 0) / SetPrivateKey (1). */
EXPORT(oc_dh_set) int oc_dh_set(DHPointer* dh, int private_part, const unsigned char* data, size_t len) {
  if (len > INT_MAX) {
    ThrowNode("ERR_OUT_OF_RANGE", "buf is too big");
    return 0;
  }
  BignumPointer num(data, len);
  return (private_part ? dh->setPrivateKey(std::move(num)) : dh->setPublicKey(std::move(num))) ? 1 : 0;
}

/** Check: the verifyError value, or -1 thrown. */
EXPORT(oc_dh_check) int oc_dh_check(DHPointer* dh) {
  auto result = dh->check();
  if (result == DHPointer::CheckResult::CHECK_FAILED) {
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Checking DH parameters failed");
    return -1;
  }
  return static_cast<int>(result);
}

/** DHBitsTraits::DeriveBits: 1 with oc_out; 0 failed, with ThrowCryptoError's error when `can_throw`. */
EXPORT(oc_dh_bits) int oc_dh_bits(const KeyData* pub_key, const KeyData* priv_key, int can_throw) {
  auto dp = DHPointer::stateless(priv_key->pkey, pub_key->pkey);
  if (!dp) {
    if (can_throw) {
      unsigned long err = ERR_get_error();
      if (err) ThrowCrypto(err, "diffieHellman failed");
    }
    return 0;
  }
  SetOut(std::move(dp));
  return 1;
}

// --- crypto_aes.cc, crypto_chacha20_poly1305.cc: WebCrypto's symmetric cipher jobs ----------------------

namespace {
constexpr size_t kAesBlockSize = 16;

/** AESKeyVariant in order: CTR, CBC, GCM, KW, OCB, each 128/192/256. */
const Cipher& AesVariantCipher(int variant) {
  static const Cipher* const kCiphers[] = {
      &Cipher::AES_128_CTR, &Cipher::AES_192_CTR, &Cipher::AES_256_CTR, &Cipher::AES_128_CBC, &Cipher::AES_192_CBC,
      &Cipher::AES_256_CBC, &Cipher::AES_128_GCM, &Cipher::AES_192_GCM, &Cipher::AES_256_GCM, &Cipher::AES_128_KW,
      &Cipher::AES_192_KW,  &Cipher::AES_256_KW,  &Cipher::AES_128_OCB, &Cipher::AES_192_OCB, &Cipher::AES_256_OCB,
  };
  return *kCiphers[variant];
}

struct AesParams {
  const Cipher& cipher;
  const unsigned char* key;
  size_t key_len;
  const unsigned char* iv;
  size_t iv_len;
  size_t length;
  const unsigned char* aad;
  size_t aad_len;
};

bool TryGetIntCipherOutputLength(size_t input_length, size_t extra, int* out) {
  if (input_length > static_cast<size_t>(INT_MAX) - extra) return false;
  *out = static_cast<int>(input_length + extra);
  return true;
}

/** AES_Cipher, and ChaCha20Poly1305CipherTraits::DoCipher when `chacha`. */
bool AeadOrBlockCipher(const AesParams& params, bool encrypt, const unsigned char* in, size_t in_len, bool chacha) {
  auto ctx = CipherCtxPointer::New();
  const bool aead = chacha || params.cipher.isGcmMode() || params.cipher.isOcbMode();
  if (params.cipher.isWrapMode()) ctx.setAllowWrap();
  if (!ctx.init(params.cipher, encrypt)) return false;
  if (!chacha && aead && !ctx.setIvLength(params.iv_len)) return false;
  if (!ctx.setKeyLength(params.key_len) || !ctx.init(Cipher(), encrypt, params.key, params.iv)) return false;
  size_t tag_len = 0;
  size_t data_len = in_len;
  if (aead) {
    tag_len = params.length;
    if (!encrypt) {
      if (data_len < tag_len) return false;
      data_len -= tag_len;
      if (params.cipher.isOcbMode() && !ctx.setAeadTagLength(tag_len)) return false;
      if (!ctx.setAeadTag({reinterpret_cast<const char*>(in) + data_len, tag_len})) return false;
    } else if (params.cipher.isOcbMode() && !ctx.setAeadTagLength(tag_len)) {
      return false;
    }
  }
  const int block_size = ctx.getBlockSize();
  if (block_size < 0) return false;
  int buf_len;
  if (!TryGetIntCipherOutputLength(data_len, static_cast<size_t>(block_size) + (encrypt ? tag_len : 0), &buf_len)) return false;
  int out_len;
  if (aead && params.aad_len && !ctx.update({params.aad, params.aad_len}, nullptr, &out_len)) return false;
  auto buf = DataPointer::Alloc(buf_len);
  auto ptr = static_cast<unsigned char*>(buf.get());
  size_t total = 0;
  if (data_len == 0) {
    out_len = 0;
    if (chacha && !ctx.update({}, ptr, &out_len)) return false;
  } else if (!ctx.update({in, data_len}, ptr, &out_len)) {
    return false;
  }
  total += out_len;
  out_len = block_size;
  if (!ctx.update({}, ptr + total, &out_len, true)) return false;
  total += out_len;
  if (encrypt && aead) {
    if (!ctx.getAeadTag(tag_len, ptr + total)) return false;
    total += tag_len;
  }
  SetOut(buf.resize(total));
  return true;
}

bool AesCtrCipher2(const AesParams& params, bool encrypt, const unsigned char* in, size_t len, const unsigned char* counter, unsigned char* out) {
  auto ctx = CipherCtxPointer::New();
  if (!ctx || !ctx.init(params.cipher, encrypt, params.key, counter)) return false;
  int out_len = 0;
  int final_len = 0;
  if (!ctx.update({in, len}, out, &out_len) || !ctx.update({}, out + out_len, &final_len, true)) return false;
  return static_cast<size_t>(out_len + final_len) == len;
}

/** AES_CTR_Cipher: a counter that would wrap restarts from zero, as WebCrypto asks. */
bool AesCtrCipher(const AesParams& params, bool encrypt, const unsigned char* in, size_t len) {
  auto ceil_div = [](size_t a, size_t b) { return a == 0 ? 0 : 1 + (a - 1) / b; };
  auto num_counters = BignumPointer::NewLShift(params.length);
  if (!num_counters) return false;
  unsigned remainder = params.length % CHAR_BIT;
  BignumPointer current_counter;
  if (remainder == 0) {
    size_t byte_length = params.length / CHAR_BIT;
    current_counter = BignumPointer(params.iv + params.iv_len - byte_length, byte_length);
  } else {
    size_t byte_length = ceil_div(params.length, CHAR_BIT);
    std::vector<unsigned char> counter(params.iv + params.iv_len - byte_length, params.iv + params.iv_len);
    counter[0] &= ~(0xFF << remainder);
    current_counter = BignumPointer(counter.data(), counter.size());
  }
  auto num_output = BignumPointer::New();
  if (!num_output.setWord(ceil_div(len, kAesBlockSize))) return false;
  if (num_output > num_counters) return false;
  auto remaining_until_reset = BignumPointer::NewSub(num_counters, current_counter);
  if (!remaining_until_reset) return false;
  auto buf = DataPointer::Alloc(len);
  auto ptr = static_cast<unsigned char*>(buf.get());
  if (remaining_until_reset >= num_output) {
    if (!AesCtrCipher2(params, encrypt, in, len, params.iv, ptr)) return false;
    SetOut(std::move(buf));
    return true;
  }
  BN_ULONG part1 = remaining_until_reset.getWord() * kAesBlockSize;
  if (!AesCtrCipher2(params, encrypt, in, part1, params.iv, ptr)) return false;
  std::vector<unsigned char> block(params.iv, params.iv + params.iv_len);
  size_t length_bytes = params.length / CHAR_BIT;
  size_t index = block.size() - length_bytes;
  memset(block.data() + index, 0, length_bytes);
  if (remainder) block[index - 1] &= 0xFF << remainder;
  if (!AesCtrCipher2(params, encrypt, in + part1, len - part1, block.data(), ptr + part1)) return false;
  SetOut(std::move(buf));
  return true;
}
}  // namespace

/**
 * AESCipherTraits::AdditionalConfig's checks: 0 OK, else the error is recorded. `length` is the
 * counter bits for CTR or the tag bytes for GCM and OCB; `iv_len` -1 for the AES-KW default IV.
 */
EXPORT(oc_aes_check) int oc_aes_check(int variant, int iv_len, uint32_t length) {
  const Cipher& cipher = AesVariantCipher(variant);
  if (!cipher) {
    ThrowNode("ERR_CRYPTO_UNKNOWN_CIPHER");
    return -1;
  }
  size_t iv_size = iv_len < 0 ? 8 : static_cast<size_t>(iv_len);
  if (!cipher.isWrapMode()) {
    if (cipher.isCtrMode()) {
      if (iv_size != 16 || length == 0 || length > 128) {
        ThrowNode("ERR_CRYPTO_INVALID_COUNTER");
        return -1;
      }
    } else if (cipher.isGcmMode() || cipher.isOcbMode()) {
      if (length > 128) {
        ThrowNode("ERR_CRYPTO_INVALID_TAG_LENGTH");
        return -1;
      }
    }
  }
  if (cipher.isOcbMode() ? (iv_size == 0 || iv_size > 15) : iv_size < static_cast<size_t>(cipher.getIvLength())) {
    ThrowNode("ERR_CRYPTO_INVALID_IV");
    return -1;
  }
  return 0;
}

/** AESCipherTraits::DoCipher: 1 OK with oc_out, 0 FAILED. */
EXPORT(oc_aes_cipher)
int oc_aes_cipher(int variant, int encrypt, const unsigned char* key, size_t key_len, const unsigned char* iv, int iv_len, uint32_t length, const unsigned char* aad,
                  size_t aad_len, const unsigned char* in, size_t in_len) {
  static const unsigned char kDefaultWrapIV[] = {0xa6, 0xa6, 0xa6, 0xa6, 0xa6, 0xa6, 0xa6, 0xa6};
  const Cipher& cipher = AesVariantCipher(variant);
  AesParams params{cipher, key, key_len, iv_len < 0 ? kDefaultWrapIV : iv, iv_len < 0 ? sizeof(kDefaultWrapIV) : static_cast<size_t>(iv_len), length, aad, aad_len};
  if (cipher.isCtrMode()) return AesCtrCipher(params, encrypt != 0, in, in_len) ? 1 : 0;
  return AeadOrBlockCipher(params, encrypt != 0, in, in_len, false) ? 1 : 0;
}

/** ChaCha20Poly1305CipherTraits::DoCipher: 1 OK, 0 FAILED, 2 INVALID_KEY_TYPE. */
EXPORT(oc_chacha20_poly1305)
int oc_chacha20_poly1305(int encrypt, const unsigned char* key, size_t key_len, const unsigned char* iv, const unsigned char* aad, size_t aad_len,
                         const unsigned char* in, size_t in_len) {
  if (key_len != 32) return 2;
  AesParams params{Cipher::CHACHA20_POLY1305, key, key_len, iv, 12, 16, aad, aad_len};
  return AeadOrBlockCipher(params, encrypt != 0, in, in_len, true) ? 1 : 0;
}

// --- crypto_util.cc FIPS, crypto_spkac.cc, crypto_argon2.cc, crypto_kmac.cc --------------------------------

EXPORT(oc_fips_enabled) int oc_fips_enabled() { return ncrypto::isFipsEnabled() ? 1 : 0; }

/** SetFipsCrypto: 1 OK, 0 with the error list recorded. */
EXPORT(oc_set_fips) int oc_set_fips(int enable) {
  ncrypto::CryptoErrorList errors;
  if (ncrypto::setFipsEnabled(enable != 0, &errors)) return 1;
  std::vector<std::string> list;
  for (const auto& error : errors) list.push_back(error);
  if (list.empty()) list.emplace_back("Ok");
  std::string message = list.back();
  list.pop_back();
  g_error = PendingError{ErrorKind::CryptoList, "", std::move(message), 0, std::move(list)};
  return 0;
}

/** SPKAC: `which` 0 verify (returns 1/0), 1 public key (PEM in oc_out; 0 for ""), 2 challenge (oc_out; 0 for ""). */
EXPORT(oc_spkac) int oc_spkac(int which, const char* input, size_t len) {
  switch (which) {
    case 0:
      return ncrypto::VerifySpkac(input, len) ? 1 : 0;
    case 1: {
      auto bio = ncrypto::ExportPublicKey(input, len);
      if (!bio) return 0;
      return BioToOut(bio) ? 1 : 0;
    }
    default: {
      auto cert = ncrypto::ExportChallenge(input, len);
      if (cert.data == nullptr) return 0;
      SetOut(DataPointer(cert.data, cert.len));
      return 1;
    }
  }
}

/** Argon2Traits::DeriveBits: 1 with oc_out, 0 failed. */
EXPORT(oc_argon2)
int oc_argon2(const char* pass, size_t pass_len, const unsigned char* salt, size_t salt_len, uint32_t lanes, uint32_t keylen, uint32_t memcost, uint32_t iter,
              const unsigned char* secret, size_t secret_len, const unsigned char* ad, size_t ad_len, uint32_t type) {
  if (keylen == 0) {
    SetOut(nullptr, 0);
    return 1;
  }
  // ncrypto::argon2 asks for one thread per lane, which needs OpenSSL's thread pool; this build has
  // one thread. The output depends on the lanes, not the threads, so it is computed with one thread.
  static const char* const kNames[] = {"ARGON2D", "ARGON2I", "ARGON2ID"};
  if (type > 2) return 0;
  auto kdf = ncrypto::DeleteFnPtr<EVP_KDF, EVP_KDF_free>{EVP_KDF_fetch(nullptr, kNames[type], nullptr)};
  if (!kdf) return 0;
  auto kctx = ncrypto::DeleteFnPtr<EVP_KDF_CTX, EVP_KDF_CTX_free>{EVP_KDF_CTX_new(kdf.get())};
  if (!kctx) return 0;
  uint32_t threads = 1;
  uint32_t version = 0x13;
  std::vector<OSSL_PARAM> params;
  params.push_back(OSSL_PARAM_construct_octet_string(OSSL_KDF_PARAM_PASSWORD, const_cast<char*>(pass_len > 0 ? pass : ""), pass_len));
  params.push_back(OSSL_PARAM_construct_octet_string(OSSL_KDF_PARAM_SALT, const_cast<unsigned char*>(salt), salt_len));
  params.push_back(OSSL_PARAM_construct_uint32(OSSL_KDF_PARAM_THREADS, &threads));
  params.push_back(OSSL_PARAM_construct_uint32(OSSL_KDF_PARAM_ARGON2_LANES, &lanes));
  params.push_back(OSSL_PARAM_construct_uint32(OSSL_KDF_PARAM_ARGON2_MEMCOST, &memcost));
  params.push_back(OSSL_PARAM_construct_uint32(OSSL_KDF_PARAM_ITER, &iter));
  params.push_back(OSSL_PARAM_construct_uint32(OSSL_KDF_PARAM_ARGON2_VERSION, &version));
  if (secret_len > 0) params.push_back(OSSL_PARAM_construct_octet_string(OSSL_KDF_PARAM_SECRET, const_cast<unsigned char*>(secret), secret_len));
  if (ad_len > 0) params.push_back(OSSL_PARAM_construct_octet_string(OSSL_KDF_PARAM_ARGON2_AD, const_cast<unsigned char*>(ad), ad_len));
  params.push_back(OSSL_PARAM_construct_end());
  auto dp = DataPointer::Alloc(keylen);
  if (!dp || EVP_KDF_derive(kctx.get(), static_cast<unsigned char*>(dp.get()), keylen, params.data()) != 1) return 0;
  SetOut(std::move(dp));
  return 1;
}

/** KmacTraits::DeriveBits: 1 with the MAC in oc_out, 0 failed. `kmac256` selects KMAC256. */
EXPORT(oc_kmac)
int oc_kmac(int kmac256, const unsigned char* key, size_t key_len, const unsigned char* custom, size_t custom_len, uint32_t length, const unsigned char* data,
            size_t data_len) {
  if (length == 0) {
    SetOut(nullptr, 0);
    return 1;
  }
  if (key_len == 0) return 0;
  auto mac = ncrypto::EVPMacPointer::Fetch(kmac256 ? OSSL_MAC_NAME_KMAC256 : OSSL_MAC_NAME_KMAC128);
  if (!mac) return 0;
  auto mac_ctx = ncrypto::EVPMacCtxPointer::New(mac.get());
  if (!mac_ctx) return 0;
  OSSL_PARAM params[3];
  size_t count = 0;
  size_t outlen = length;
  params[count++] = OSSL_PARAM_construct_size_t(OSSL_MAC_PARAM_SIZE, &outlen);
  if (custom_len > 0) params[count++] = OSSL_PARAM_construct_octet_string(OSSL_MAC_PARAM_CUSTOM, const_cast<unsigned char*>(custom), custom_len);
  params[count] = OSSL_PARAM_construct_end();
  if (!mac_ctx.init({key, key_len}, params) || !mac_ctx.update({data, data_len})) return 0;
  auto result = mac_ctx.final(length);
  if (!result) return 0;
  SetOut(std::move(result));
  return 1;
}
