// What the glue files (openssl.cc, x509.cc, tls.cc, pqc.cc) share: the one output buffer, the
// pending error the binding throws, and asymmetric key data. openssl.cc defines the functions.
#pragma once

#include <cstdint>
#include <cstdio>
#include <string>
#include <string_view>

#include "ncrypto.h"

#define EXPORT(name) extern "C" __attribute__((export_name(#name)))

namespace glue {

using ncrypto::BignumPointer;
using ncrypto::DataPointer;
using ncrypto::EVPKeyCtxPointer;
using ncrypto::EVPKeyPointer;
using ncrypto::KeyAlgorithm;

// OpenSSL 3.5's evp.h names the ML-DSA and SLH-DSA key types but not ML-KEM's.
#ifndef EVP_PKEY_ML_KEM_512
#define EVP_PKEY_ML_KEM_512 NID_ML_KEM_512
#define EVP_PKEY_ML_KEM_768 NID_ML_KEM_768
#define EVP_PKEY_ML_KEM_1024 NID_ML_KEM_1024
#endif

/**
 * The key's EVP_PKEY_get_id (NID_undef for none), the key ids the binding works with. A
 * provider-only key (an imported ML-DSA, ML-KEM, or SLH-DSA one) has id -1; its type name's NID
 * (short name, then long name) stands in.
 */
inline int KeyId(const EVPKeyPointer& pkey) {
  if (!pkey) return NID_undef;
  const int id = EVP_PKEY_get_id(pkey.get());
  if (id != -1) return id;
  const char* name = EVP_PKEY_get0_type_name(pkey.get());
  if (name == nullptr) return id;
  int nid = OBJ_sn2nid(name);
  if (nid == NID_undef) nid = OBJ_ln2nid(name);
  return nid == NID_undef ? id : nid;
}

/** The ncrypto KeyAlgorithm for a key id, by its long name and then its short name; null if none. */
inline const KeyAlgorithm* AlgorithmFromId(int id) {
  if (id == NID_undef) return nullptr;
  if (const auto* algorithm = KeyAlgorithm::FromName(OBJ_nid2ln(id))) return algorithm;
  return KeyAlgorithm::FromName(OBJ_nid2sn(id));
}

/** A key generation context for a key id. */
inline EVPKeyCtxPointer CtxFromId(int id) { return EVPKeyCtxPointer(EVP_PKEY_CTX_new_id(id, nullptr)); }

/** KeyAlgorithm::isOneShot for the key's algorithm (EdDSA, ML-DSA, SLH-DSA). */
inline bool IsOneShot(const EVPKeyPointer& pkey) {
  const auto* algorithm = pkey.getAlgorithm();
  return algorithm != nullptr && algorithm->isOneShot();
}

/** The output buffer (oc_out_*), which the binding copies out before the next call. */
void SetOut(DataPointer&& data);
void SetOut(const void* data, size_t len);
void SetOut(const std::string& text);

/** THROW_ERR_*(env, message): an empty message takes the code's default in the binding. */
void ThrowNode(const char* code, std::string message = "");
/** ThrowCryptoError(env, err, message). */
void ThrowCrypto(uint32_t err, const char* message = nullptr);
/** CryptoErrorStore::ToException with no message: the last captured error is the message. */
void ThrowCryptoList(const char* fallback);

enum KeyType { kKeyTypeSecret = 0, kKeyTypePublic = 1, kKeyTypePrivate = 2 };

/** KeyObjectData for a public or private key; secret keys stay in the binding. */
struct KeyData {
  int type;
  EVPKeyPointer pkey;
};

inline KeyData* NewKey(int type, EVPKeyPointer&& pkey) { return new KeyData{type, std::move(pkey)}; }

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

/**
 * Length-prefixed values for the binding to read in order (src/bindings/native-record.ts): each
 * value is a one-byte tag and its payload; lengths and counts are little-endian uint32. Unlike
 * Props, strings may hold any byte.
 */
class Record {
 public:
  /** 'u': undefined. */
  void undefined() { text_.push_back('u'); }
  /** 's': a string V8 decodes as UTF-8 (String::NewFromUtf8). */
  void utf8(std::string_view value) { blob('s', value); }
  /** 'l': a one-byte string (OneByteString). */
  void latin1(std::string_view value) { blob('l', value); }
  /** 'x': a Buffer. */
  void buffer(const void* data, size_t len) { blob('x', std::string_view(static_cast<const char*>(data), len)); }
  /** 'b': a boolean. */
  void boolean(bool value) {
    text_.push_back('b');
    text_.push_back(value ? 1 : 0);
  }
  /** 'i': an int32. */
  void int32(int32_t value) {
    text_.push_back('i');
    u32(static_cast<uint32_t>(value));
  }
  /** 'a': an array of `count` values that follow. */
  void array(uint32_t count) {
    text_.push_back('a');
    u32(count);
  }
  /** 'n': a null-prototype object of `count` name and value pairs that follow (names are 's'). */
  void object(uint32_t count) {
    text_.push_back('n');
    u32(count);
  }
  void emit() { SetOut(text_); }
  std::string& text() { return text_; }

 private:
  void blob(char tag, std::string_view value) {
    text_.push_back(tag);
    u32(static_cast<uint32_t>(value.size()));
    text_.append(value);
  }
  void u32(uint32_t value) {
    for (int i = 0; i < 4; i++) text_.push_back(static_cast<char>((value >> (8 * i)) & 0xff));
  }
  std::string text_;
};

/** pqc.cc: which post-quantum family a key id (KeyId) is. */
bool IsMlDsaId(int id);
bool IsMlKemId(int id);
bool IsSlhDsaId(int id);
bool IsPqcId(int id);
/** pqc.cc: RawSeed into oc_out; false after recording the error. */
bool RawSeedToOut(const KeyData* key);

}  // namespace glue
