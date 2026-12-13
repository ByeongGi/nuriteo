// The post-quantum parts of Node's src/crypto/*.cc below V8: ML-DSA, ML-KEM, and SLH-DSA keys
// (crypto_keys.cc's OPENSSL_WITH_PQC branches and crypto_ml_dsa.cc), and the KEM jobs (crypto_kem.cc,
// which also serve RSA, EC, and X25519/X448 keys). ncrypto and OpenSSL 3.5 do the work.
#include <cstring>

#include "glue.h"

namespace glue {

using ncrypto::DataPointer;
using ncrypto::EVPKeyPointer;

namespace {

/** crypto_keys.cc's GetNidFromName, the post-quantum rows; the names are also ncrypto's pqc_mappings. */
constexpr struct {
  const char* name;
  const char* type;  // GetAsymmetricKeyType's string (env.h's crypto_*_string).
  int nid;
} kPqcKeys[] = {
    {"ML-DSA-44", "ml-dsa-44", EVP_PKEY_ML_DSA_44},
    {"ML-DSA-65", "ml-dsa-65", EVP_PKEY_ML_DSA_65},
    {"ML-DSA-87", "ml-dsa-87", EVP_PKEY_ML_DSA_87},
    {"ML-KEM-512", "ml-kem-512", EVP_PKEY_ML_KEM_512},
    {"ML-KEM-768", "ml-kem-768", EVP_PKEY_ML_KEM_768},
    {"ML-KEM-1024", "ml-kem-1024", EVP_PKEY_ML_KEM_1024},
    {"SLH-DSA-SHA2-128f", "slh-dsa-sha2-128f", EVP_PKEY_SLH_DSA_SHA2_128F},
    {"SLH-DSA-SHA2-128s", "slh-dsa-sha2-128s", EVP_PKEY_SLH_DSA_SHA2_128S},
    {"SLH-DSA-SHA2-192f", "slh-dsa-sha2-192f", EVP_PKEY_SLH_DSA_SHA2_192F},
    {"SLH-DSA-SHA2-192s", "slh-dsa-sha2-192s", EVP_PKEY_SLH_DSA_SHA2_192S},
    {"SLH-DSA-SHA2-256f", "slh-dsa-sha2-256f", EVP_PKEY_SLH_DSA_SHA2_256F},
    {"SLH-DSA-SHA2-256s", "slh-dsa-sha2-256s", EVP_PKEY_SLH_DSA_SHA2_256S},
    {"SLH-DSA-SHAKE-128f", "slh-dsa-shake-128f", EVP_PKEY_SLH_DSA_SHAKE_128F},
    {"SLH-DSA-SHAKE-128s", "slh-dsa-shake-128s", EVP_PKEY_SLH_DSA_SHAKE_128S},
    {"SLH-DSA-SHAKE-192f", "slh-dsa-shake-192f", EVP_PKEY_SLH_DSA_SHAKE_192F},
    {"SLH-DSA-SHAKE-192s", "slh-dsa-shake-192s", EVP_PKEY_SLH_DSA_SHAKE_192S},
    {"SLH-DSA-SHAKE-256f", "slh-dsa-shake-256f", EVP_PKEY_SLH_DSA_SHAKE_256F},
    {"SLH-DSA-SHAKE-256s", "slh-dsa-shake-256s", EVP_PKEY_SLH_DSA_SHAKE_256S},
};

/** StringEqualNoCase. */
bool EqualNoCase(const char* a, const char* b) {
  for (; *a != '\0' && *b != '\0'; a++, b++) {
    char x = *a >= 'A' && *a <= 'Z' ? static_cast<char>(*a + 32) : *a;
    char y = *b >= 'A' && *b <= 'Z' ? static_cast<char>(*b + 32) : *b;
    if (x != y) return false;
  }
  return *a == *b;
}

}  // namespace

bool IsMlDsaId(int id) { return id == EVP_PKEY_ML_DSA_44 || id == EVP_PKEY_ML_DSA_65 || id == EVP_PKEY_ML_DSA_87; }
bool IsMlKemId(int id) { return id == EVP_PKEY_ML_KEM_512 || id == EVP_PKEY_ML_KEM_768 || id == EVP_PKEY_ML_KEM_1024; }

bool IsSlhDsaId(int id) {
  switch (id) {
    case EVP_PKEY_SLH_DSA_SHA2_128F:
    case EVP_PKEY_SLH_DSA_SHA2_128S:
    case EVP_PKEY_SLH_DSA_SHA2_192F:
    case EVP_PKEY_SLH_DSA_SHA2_192S:
    case EVP_PKEY_SLH_DSA_SHA2_256F:
    case EVP_PKEY_SLH_DSA_SHA2_256S:
    case EVP_PKEY_SLH_DSA_SHAKE_128F:
    case EVP_PKEY_SLH_DSA_SHAKE_128S:
    case EVP_PKEY_SLH_DSA_SHAKE_192F:
    case EVP_PKEY_SLH_DSA_SHAKE_192S:
    case EVP_PKEY_SLH_DSA_SHAKE_256F:
    case EVP_PKEY_SLH_DSA_SHAKE_256S:
      return true;
    default:
      return false;
  }
}

bool IsPqcId(int id) { return IsMlDsaId(id) || IsMlKemId(id) || IsSlhDsaId(id); }

/** RawSeed and ToEncodedPrivateKey's RAW_SEED: the ML-DSA or ML-KEM seed in oc_out. */
bool RawSeedToOut(const KeyData* key) {
  const auto& pkey = key->pkey;
  if (!IsMlDsaId(pkey.id()) && !IsMlKemId(pkey.id())) {
    ThrowNode("ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS");
    return false;
  }
  auto seed = pkey.rawSeed();
  if (!seed) {
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to get raw seed");
    return false;
  }
  SetOut(std::move(seed));
  return true;
}

/** ExportJwkMlDsaKey: Props in Node's order (priv, kty, alg, pub); false after recording the error. */
bool ExportJwkMlDsa(const KeyData* key, Props& props) {
  const auto& pkey = key->pkey;
  const char* alg = nullptr;
  for (const auto& entry : kPqcKeys) {
    if (entry.nid == pkey.id()) alg = entry.name;
  }
  if (key->type == kKeyTypePrivate) {
    auto seed = pkey.rawSeed();
    if (!seed) {
      ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "key does not have an available seed");
      return false;
    }
    props.bytes("priv", static_cast<const unsigned char*>(seed.get()), seed.size());
  }
  props.str("kty", "AKP");
  props.str("alg", alg);
  auto pub = pkey.rawPublicKey();
  if (!pub) return false;
  props.bytes("pub", static_cast<const unsigned char*>(pub.get()), pub.size());
  return true;
}

}  // namespace glue

using namespace glue;

/** GetAsymmetricKeyType for a post-quantum key id: its name, or null for any other id. */
EXPORT(oc_pqc_type_name) const char* oc_pqc_type_name(int id) {
  for (const auto& entry : kPqcKeys) {
    if (entry.nid == id) return entry.type;
  }
  return nullptr;
}

/** RawSeed. */
EXPORT(oc_key_raw_seed) int oc_key_raw_seed(const KeyData* key) { return RawSeedToOut(key) ? 1 : 0; }

/**
 * InitPqcRaw: a key from a raw public key, an ML-DSA/ML-KEM seed, or an SLH-DSA private key; null
 * for `false`. `name` is matched as GetNidFromName does, ignoring case.
 */
EXPORT(oc_key_init_pqc_raw) KeyData* oc_key_init_pqc_raw(const char* name, const unsigned char* data, size_t len, int type) {
  ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
  int id = 0;
  for (const auto& entry : kPqcKeys) {
    if (EqualNoCase(name, entry.name)) id = entry.nid;
  }
  if (id == 0) return nullptr;
  ncrypto::Buffer<const unsigned char> buffer{data, len};
  EVPKeyPointer pkey;
  if (type != kKeyTypePrivate) {
    pkey = EVPKeyPointer::NewRawPublic(id, buffer);
  } else if (IsSlhDsaId(id)) {
    pkey = EVPKeyPointer::NewRawPrivate(id, buffer);
  } else {
    pkey = EVPKeyPointer::NewRawSeed(id, buffer);
  }
  if (!pkey) return nullptr;
  return NewKey(type, std::move(pkey));
}

/**
 * KEMEncapsulateTraits::DeriveBits (`ciphertext` unused) and KEMDecapsulateTraits::DeriveBits.
 * Encapsulation leaves [ciphertext length][shared key length] (little-endian uint32), the ciphertext,
 * then the shared key in oc_out, as DoKEMEncapsulate packs them; decapsulation leaves the shared key.
 * 1 OK; 0 failed, with Node's error recorded when `can_throw` (a sync job) and OpenSSL's queue left
 * for oc_job_failed otherwise.
 */
EXPORT(oc_kem) int oc_kem(const KeyData* key, int decapsulate, const unsigned char* ciphertext, size_t ciphertext_len, int can_throw) {
  if (decapsulate) {
    auto shared_key = ncrypto::KEM::Decapsulate(key->pkey, {ciphertext, ciphertext_len});
    if (!shared_key) {
      if (can_throw) {
        ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to perform decapsulation");
        ERR_clear_error();
      }
      return 0;
    }
    SetOut(std::move(shared_key));
    return 1;
  }
  auto result = ncrypto::KEM::Encapsulate(key->pkey);
  if (!result) {
    if (can_throw) {
      ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to perform encapsulation");
      ERR_clear_error();
    }
    return 0;
  }
  const size_t ct_len = result->ciphertext.size();
  const size_t sk_len = result->shared_key.size();
  auto out = DataPointer::Alloc(8 + ct_len + sk_len);
  auto* ptr = static_cast<unsigned char*>(out.get());
  for (int i = 0; i < 4; i++) {
    ptr[i] = static_cast<unsigned char>((ct_len >> (8 * i)) & 0xff);
    ptr[4 + i] = static_cast<unsigned char>((sk_len >> (8 * i)) & 0xff);
  }
  memcpy(ptr + 8, result->ciphertext.get(), ct_len);
  memcpy(ptr + 8 + ct_len, result->shared_key.get(), sk_len);
  SetOut(std::move(out));
  return 1;
}
