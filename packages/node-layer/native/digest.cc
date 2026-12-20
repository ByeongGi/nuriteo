// The parts of Node's src/crypto/crypto_hash.cc and crypto_hmac.cc below V8, over ncrypto and
// OpenSSL's EVP digests: the EVP_MD cache GetDigestImplementation keeps, getHashes, Hash, Hmac,
// oneShotDigest, HashJob, and HmacJob, and crypto_mac.cc's Mac over EVP_MAC. src/bindings/crypto.ts and
// crypto-mac.ts call these.
#include <algorithm>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

#include <openssl/core_names.h>
#include <openssl/params.h>

#include "glue.h"

using ncrypto::DataPointer;
using ncrypto::EVPMDCtxPointer;
using ncrypto::HMACCtxPointer;

using namespace glue;

namespace {

/**
 * Environment's provider_digest_cache (ncrypto::DigestCache, which keeps the fetched EVP_MDs, their
 * aliases, and HMAC templates per FIPS state generation), hash_cache_generation, and
 * supported_hash_algorithms.
 */
ncrypto::DigestCache g_cache;
uint64_t g_generation = 0;
std::vector<std::string> g_supported;
/** Digests fetched outside the cache (a generation change mid-lookup); GetDigestImplementation's digest_owner, kept alive. */
std::vector<std::unique_ptr<ncrypto::Digest>> g_uncached;

/** ResetHashCache. */
void ResetHashCache(uint64_t generation) {
  g_cache.reset(generation);
  g_supported.clear();
  g_generation = generation;
}

/** SynchronizeHashCache. */
bool SynchronizeHashCache() {
  const uint64_t generation = ncrypto::getFipsStateGeneration();
  if (g_generation == generation) return false;
  ResetHashCache(generation);
  return true;
}

struct MaybeCachedMD {
  const EVP_MD* cached_md = nullptr;
  const EVP_MD* digest = nullptr;
  int32_t cache_id = -1;
};

const EVP_MD* KeepUncached(const ncrypto::Digest& digest) {
  g_uncached.push_back(std::make_unique<ncrypto::Digest>(digest));
  return g_uncached.back()->get();
}

/** FetchAndMaybeCacheMD (NCRYPTO_USE_OPENSSL3_PROVIDER). */
MaybeCachedMD FetchAndMaybeCacheMD(const char* search_name, const char* fetch_name = nullptr) {
  SynchronizeHashCache();
  const uint64_t generation = g_generation;
  const EVP_MD* legacy = nullptr;
  if (auto cached = g_cache.lookup(search_name, generation); cached.digest != nullptr) return {cached.digest, cached.digest, cached.id};
  if (fetch_name == nullptr) {
    legacy = ncrypto::getDigestByName(search_name);
    if (legacy != nullptr) {
      if (legacy == EVP_md_null()) return {};
      fetch_name = EVP_MD_get0_name(legacy);
      if (fetch_name == nullptr) return {nullptr, legacy, -1};
    } else {
      fetch_name = search_name;
    }
  }
  const ncrypto::Digest digest = ncrypto::Digest::Fetch(fetch_name);
  if (!digest) return legacy == nullptr ? MaybeCachedMD{} : MaybeCachedMD{nullptr, legacy, -1};
  if (generation == ncrypto::getFipsStateGeneration()) {
    auto cached = g_cache.insert(search_name, digest.get(), generation);
    if (cached.digest != nullptr) return {cached.digest, cached.digest, cached.id};
  }
  return {nullptr, KeepUncached(digest), -1};
}

void SaveSupportedHashAlgorithmsAndCacheMD(const EVP_MD*, const char* from, const char*, void*) {
  if (!from) return;
  const ncrypto::Digest legacy = ncrypto::Digest::FromName(from);
  const char* canonical_name = legacy ? EVP_MD_get0_name(legacy) : nullptr;
  if (canonical_name == nullptr) return;
  auto result = FetchAndMaybeCacheMD(from, canonical_name);
  if (result.cached_md || result.digest) g_supported.push_back(from);
}

/** SaveSupportedProviderHashName: provider names other than dotted OIDs, lowercased. */
void SaveSupportedProviderHashName(const char* name, void*) {
  if (name == nullptr) return;
  std::string normalized(name);
  bool dotted = normalized.find('.') != std::string::npos;
  for (unsigned char c : normalized) {
    if (!((c >= '0' && c <= '9') || c == '.')) dotted = false;
  }
  if (dotted) return;
  for (auto& c : normalized) {
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c + ('a' - 'A'));
  }
  auto result = FetchAndMaybeCacheMD(normalized.c_str(), normalized.c_str());
  if (result.cached_md || result.digest) g_supported.push_back(normalized);
}

void SaveSupportedProviderHashAlgorithms(EVP_MD* md, void*) { EVP_MD_names_do_all(md, SaveSupportedProviderHashName, nullptr); }

/** GetSupportedHashAlgorithms. */
const std::vector<std::string>& GetSupportedHashAlgorithms() {
  while (true) {
    SynchronizeHashCache();
    const uint64_t generation = g_generation;
    if (g_supported.empty()) {
      ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
      EVP_MD_do_all_sorted(SaveSupportedHashAlgorithmsAndCacheMD, nullptr);
      EVP_MD_do_all_provided(nullptr, SaveSupportedProviderHashAlgorithms, nullptr);
    }
    const uint64_t current = ncrypto::getFipsStateGeneration();
    if (generation == current) return g_supported;
    ResetHashCache(current);
  }
}

}  // namespace

/**
 * GetDigestImplementation without a cached id: the EVP_MD for `name`, or null. `id` receives the
 * cache id, -1 when the digest is not cached.
 */
EXPORT(oc_dg_lookup) const EVP_MD* oc_dg_lookup(const char* name, int32_t* id) {
  auto result = FetchAndMaybeCacheMD(name);
  *id = result.cache_id;
  return result.cached_md ? result.cached_md : result.digest;
}

/** GetCachedMDByID: null when the id is not cached in the current generation. */
EXPORT(oc_dg_cached) const EVP_MD* oc_dg_cached(uint32_t id) {
  if (SynchronizeHashCache()) return nullptr;
  return g_cache.lookup(static_cast<int32_t>(id), g_generation).digest;
}

/** Digest::FromName (HmacInit, HashTraits and HmacTraits::AdditionalConfig): the EVP_MD, or null. */
EXPORT(oc_dg_by_name) const EVP_MD* oc_dg_by_name(const char* name) { return ncrypto::getDigestByName(name); }

/**
 * What the binding needs of a digest: `ints` = [EVP_MD_size, the length HashInit and OneShotDigest
 * default to (16 and 32 for SHAKE128 and SHAKE256, which OpenSSL 3.4 sizes 0), XOF flag], and the
 * digest's OpenSSL name (EVP_MD_get0_name) returned.
 */
EXPORT(oc_dg_info) const char* oc_dg_info(const EVP_MD* md, int* ints) {
  const int size = EVP_MD_size(md);
  const bool xof = (EVP_MD_flags(md) & EVP_MD_FLAG_XOF) != 0;
  int length = size;
  if (xof && length == 0) {
    const char* name = OBJ_nid2sn(EVP_MD_type(md));
    if (name != nullptr && strcmp(name, "SHAKE128") == 0) length = 16;
    if (name != nullptr && strcmp(name, "SHAKE256") == 0) length = 32;
  }
  ints[0] = size;
  ints[1] = length;
  ints[2] = xof ? 1 : 0;
  return EVP_MD_get0_name(md);
}

/** GetSupportedHashAlgorithms: the names NUL-separated in oc_out. */
EXPORT(oc_dg_hashes) void oc_dg_hashes() {
  std::string names;
  for (const auto& name : GetSupportedHashAlgorithms()) {
    names += name;
    names.push_back('\0');
  }
  ERR_clear_error();
  SetOut(names);
}

/** GetCachedAliases: alias, NUL, decimal id, NUL, for each, in oc_out. */
EXPORT(oc_dg_cached_aliases) void oc_dg_cached_aliases() {
  SynchronizeHashCache();
  std::string text;
  for (const auto& [alias, id] : g_cache.aliases()) {
    text += alias;
    text.push_back('\0');
    text += std::to_string(id);
    text.push_back('\0');
  }
  SetOut(text);
}

/** An EVPMDCtxPointer initialized for `md` (HashInit's digestInit), or a copy of `orig`; null after recording the error. */
EXPORT(oc_dg_ctx_new) EVP_MD_CTX* oc_dg_ctx_new(const EVP_MD* md, const EVP_MD_CTX* orig) {
  auto ctx = EVPMDCtxPointer::New();
  if (orig != nullptr ? EVP_MD_CTX_copy(ctx.get(), orig) != 1 : !ctx.digestInit(md)) {
    ThrowCrypto(ERR_get_error(), orig != nullptr ? "Digest copy error" : "Digest method not supported");
    return nullptr;
  }
  return ctx.release();
}

EXPORT(oc_dg_ctx_update) int oc_dg_ctx_update(EVP_MD_CTX* ctx, const void* data, size_t len) { return EVP_DigestUpdate(ctx, data, len) > 0 ? 1 : 0; }

/** EVPMDCtxPointer::digestFinalInto: 1 with `length` bytes at `out`, 0 after recording ThrowCryptoError's error. */
EXPORT(oc_dg_ctx_final) int oc_dg_ctx_final(EVP_MD_CTX* ctx, unsigned char* out, size_t length) {
  const int ret = length == static_cast<size_t>(EVP_MD_CTX_size(ctx)) ? EVP_DigestFinal_ex(ctx, out, nullptr) : EVP_DigestFinalXOF(ctx, out, length);
  if (ret == 1) return 1;
  ThrowCrypto(ERR_get_error());
  return 0;
}

EXPORT(oc_dg_ctx_free) void oc_dg_ctx_free(EVP_MD_CTX* ctx) { EVP_MD_CTX_free(ctx); }

/** Hmac::HmacInit after the digest lookup: the context (an HMACCtxPointer), or null after recording the error. */
EXPORT(oc_dg_hmac_new) HMACCtxPointer* oc_dg_hmac_new(const EVP_MD* md, const void* key, size_t key_len) {
  const ncrypto::Digest digest = ncrypto::Digest::Ref(md);
  // NewHmacContext: a clone of the cache's keyless template for a cached digest, else a new context.
  HMACCtxPointer ctx;
  SynchronizeHashCache();
  if (const auto* hmac_template = g_cache.getHmacTemplate(md, g_generation)) ctx = hmac_template->clone();
  if (!ctx) ctx = HMACCtxPointer::New();
  if (!ctx.init({.data = key_len == 0 ? "" : key, .len = key_len}, digest)) {
    ThrowCrypto(ERR_get_error());
    return nullptr;
  }
  return new HMACCtxPointer(std::move(ctx));
}

EXPORT(oc_dg_hmac_update) int oc_dg_hmac_update(HMACCtxPointer* ctx, const void* data, size_t len) {
  return ctx->update({.data = data, .len = len}) ? 1 : 0;
}

/** Hmac::HmacDigest: 1 with the MAC in oc_out, 0 after recording the error. The binding frees the context after. */
EXPORT(oc_dg_hmac_digest) int oc_dg_hmac_digest(HMACCtxPointer* ctx) {
  unsigned char md_value[ncrypto::Digest::MAX_SIZE];
  ncrypto::Buffer<void> buf{.data = md_value, .len = sizeof(md_value)};
  if (!ctx->digestInto(&buf)) {
    ThrowCrypto(ERR_get_error(), "Failed to finalize HMAC");
    return 0;
  }
  SetOut(md_value, buf.len);
  return 1;
}

EXPORT(oc_dg_hmac_free) void oc_dg_hmac_free(HMACCtxPointer* ctx) { delete ctx; }

// --- Mac (crypto_mac.cc, over ncrypto's MacCache) ---------------------------------------------------

namespace {

/** Environment's provider_mac_cache, mac_cache_generation, and supported_mac_algorithms. */
ncrypto::MacCache g_mac_cache;
uint64_t g_mac_generation = 0;
std::vector<std::string> g_supported_macs;
bool g_supported_macs_initialized = false;
/** MACs fetched outside the cache (a generation change mid-lookup), kept alive as mac_owner keeps them. */
std::vector<ncrypto::EVPMacPointer> g_uncached_macs;

void ResetMacCache(uint64_t generation) {
  g_mac_cache.reset(generation);
  g_supported_macs.clear();
  g_supported_macs_initialized = false;
  g_mac_generation = generation;
}

bool SynchronizeMacCache() {
  const uint64_t generation = ncrypto::getFipsStateGeneration();
  if (g_mac_generation == generation) return false;
  ResetMacCache(generation);
  return true;
}

struct MaybeCachedMac {
  EVP_MAC* mac = nullptr;
  int32_t cache_id = -1;
  ncrypto::MacKind kind = ncrypto::MacKind::kOther;
};

MaybeCachedMac FetchAndMaybeCacheMac(const char* name) {
  SynchronizeMacCache();
  const uint64_t generation = g_mac_generation;
  if (auto cached = g_mac_cache.lookup(name, generation); cached.mac != nullptr) return {cached.mac, cached.id, cached.kind};
  ncrypto::EVPMacPointer mac;
  {
    ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
    mac = ncrypto::EVPMacPointer::Fetch(name);
  }
  if (!mac) return {};
  if (generation == ncrypto::getFipsStateGeneration()) {
    auto cached = g_mac_cache.insert(name, std::move(mac), generation);
    if (cached.mac != nullptr) return {cached.mac, cached.id, cached.kind};
    if (!mac) return {};
  }
  const ncrypto::MacKind kind = ncrypto::MacCache::GetKind(mac.get());
  g_uncached_macs.push_back(std::move(mac));
  return {g_uncached_macs.back().get(), -1, kind};
}

/** GetMacImplementation: by the id lib/ cached for the name, else by the name. */
MaybeCachedMac GetMacImplementation(const char* name, int32_t cache_id) {
  if (cache_id != -1 && !SynchronizeMacCache()) {
    auto cached = g_mac_cache.lookup(cache_id, g_mac_generation);
    if (cached.mac != nullptr) return {cached.mac, -1, cached.kind};
  }
  return FetchAndMaybeCacheMac(name);
}

void MaybeThrowMacError(const char* message, bool operation_failed_otherwise) {
  const unsigned long error = ERR_get_error();  // NOLINT(runtime/int)
  if (error != 0) {
    ERR_clear_error();
    ThrowCrypto(static_cast<uint32_t>(error), message);
  } else if (operation_failed_otherwise) {
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", message);
  }
}

bool RequireSettableParameter(const ncrypto::EVPMacCtxPointer& context, const char* algorithm, const char* option, const char* parameter, unsigned int type) {
  const OSSL_PARAM* settable = context.getSettableParams();
  const OSSL_PARAM* descriptor = settable == nullptr ? nullptr : OSSL_PARAM_locate_const(settable, parameter);
  if (descriptor != nullptr && descriptor->data_type == type) return true;
  ThrowNode("ERR_INVALID_ARG_VALUE", std::string("The property 'options.") + option + "' is not supported by MAC " + algorithm);
  return false;
}

void SaveMacName(const char* name, void*) {
  if (name == nullptr) return;
  std::string normalized(name);
  bool dotted = normalized.find('.') != std::string::npos;
  for (unsigned char c : normalized) {
    if (!((c >= '0' && c <= '9') || c == '.')) dotted = false;
  }
  if (dotted) return;
  for (auto& c : normalized) {
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c + ('a' - 'A'));
  }
  g_supported_macs.push_back(std::move(normalized));
}

void SaveSupportedProviderMac(EVP_MAC* enumerated, void*) {
  const char* name = EVP_MAC_get0_name(enumerated);
  if (name == nullptr) return;
  auto result = FetchAndMaybeCacheMac(name);
  if (result.mac == nullptr) return;
  EVP_MAC_names_do_all(result.mac, SaveMacName, nullptr);
}

const std::vector<std::string>& GetSupportedMacAlgorithms() {
  while (true) {
    SynchronizeMacCache();
    const uint64_t generation = g_mac_generation;
    if (!g_supported_macs_initialized) {
      ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
      EVP_MAC_do_all_provided(nullptr, SaveSupportedProviderMac, nullptr);
      std::sort(g_supported_macs.begin(), g_supported_macs.end());
      g_supported_macs.erase(std::unique(g_supported_macs.begin(), g_supported_macs.end()), g_supported_macs.end());
      g_supported_macs_initialized = true;
    }
    const uint64_t current = ncrypto::getFipsStateGeneration();
    if (generation == current) return g_supported_macs;
    ResetMacCache(current);
  }
}

}  // namespace

/** Mac::GetMacs: GetSupportedMacAlgorithms, NUL-separated in oc_out. */
EXPORT(oc_mac_names) void oc_mac_names() {
  std::string names;
  for (const auto& name : GetSupportedMacAlgorithms()) {
    names += name;
    names.push_back('\0');
  }
  SetOut(names);
}

/** Mac::GetCachedAliases: alias, NUL, decimal id, NUL, for each, in oc_out. */
EXPORT(oc_mac_cached_aliases) void oc_mac_cached_aliases() {
  SynchronizeMacCache();
  std::string text;
  for (const auto& [alias, id] : g_mac_cache.aliases()) {
    text += alias;
    text.push_back('\0');
    text += std::to_string(id);
    text.push_back('\0');
  }
  SetOut(text);
}

/**
 * Mac::New's InitializeMacContext: the EVP_MAC_CTX, with out[0] the cache id to record for `name`
 * (-1 for none) and out[1] the output size; null after recording InitializeMacContext's error.
 * `digest` and `cipher` may be null; a length of -1 is an absent iv, customization, or salt.
 */
EXPORT(oc_mac_new)
EVP_MAC_CTX* oc_mac_new(const char* name, int32_t cache_id, const char* digest, const char* cipher, const uint8_t* key, size_t key_len, const uint8_t* iv,
                        int iv_len, const uint8_t* custom, int custom_len, const uint8_t* salt, int salt_len, int has_output_length, uint32_t output_length,
                        int32_t* out) {
  out[0] = -1;
  out[1] = 0;
  auto result = GetMacImplementation(name, cache_id);
  if (result.mac == nullptr) {
    ThrowNode("ERR_CRYPTO_INVALID_MAC", std::string("Invalid MAC: ") + name);
    return nullptr;
  }
  const bool has_iv = iv_len >= 0;
  if (result.kind == ncrypto::MacKind::kHmac && digest == nullptr) {
    ThrowNode("ERR_INVALID_ARG_VALUE", "The property 'options.digest' is required for HMAC");
    return nullptr;
  }
  if (result.kind == ncrypto::MacKind::kCmac && cipher == nullptr) {
    ThrowNode("ERR_INVALID_ARG_VALUE", "The property 'options.cipher' is required for CMAC");
    return nullptr;
  }
  if (result.kind == ncrypto::MacKind::kGmac) {
    if (cipher == nullptr) {
      ThrowNode("ERR_INVALID_ARG_VALUE", "The property 'options.cipher' is required for GMAC");
      return nullptr;
    }
    if (!has_iv || iv_len == 0) {
      ThrowNode("ERR_INVALID_ARG_VALUE", "The property 'options.iv' must be non-empty for GMAC");
      return nullptr;
    }
  }

  ncrypto::EVPMacCtxPointer context = ncrypto::EVPMacCtxPointer::New(result.mac);
  if (!context) {
    MaybeThrowMacError("Failed to create MAC context", true);
    return nullptr;
  }
  OSSL_PARAM params[7];
  size_t count = 0;
  if (digest != nullptr) {
    if (!RequireSettableParameter(context, name, "digest", OSSL_MAC_PARAM_DIGEST, OSSL_PARAM_UTF8_STRING)) return nullptr;
    params[count++] = OSSL_PARAM_construct_utf8_string(OSSL_MAC_PARAM_DIGEST, const_cast<char*>(digest), 0);
  }
  if (cipher != nullptr) {
    if (!RequireSettableParameter(context, name, "cipher", OSSL_MAC_PARAM_CIPHER, OSSL_PARAM_UTF8_STRING)) return nullptr;
    params[count++] = OSSL_PARAM_construct_utf8_string(OSSL_MAC_PARAM_CIPHER, const_cast<char*>(cipher), 0);
  }
  unsigned char empty_parameter = 0;
  auto add_bytes = [&](const uint8_t* data, int len, const char* option, const char* parameter) {
    if (len < 0) return true;
    if (!RequireSettableParameter(context, name, option, parameter, OSSL_PARAM_OCTET_STRING)) return false;
    void* value = len == 0 ? static_cast<void*>(&empty_parameter) : const_cast<uint8_t*>(data);
    params[count++] = OSSL_PARAM_construct_octet_string(parameter, value, static_cast<size_t>(len));
    return true;
  };
  if (!add_bytes(iv, iv_len, "iv", OSSL_MAC_PARAM_IV) || !add_bytes(custom, custom_len, "customization", OSSL_MAC_PARAM_CUSTOM) ||
      !add_bytes(salt, salt_len, "salt", OSSL_MAC_PARAM_SALT)) {
    return nullptr;
  }
  size_t requested = output_length;
  if (has_output_length) {
    if (!RequireSettableParameter(context, name, "outputLength", OSSL_MAC_PARAM_SIZE, OSSL_PARAM_UNSIGNED_INTEGER)) return nullptr;
    params[count++] = OSSL_PARAM_construct_size_t(OSSL_MAC_PARAM_SIZE, &requested);
  }
  params[count] = OSSL_PARAM_construct_end();

  static const unsigned char empty_key = 0;
  if (!context.init({.data = key_len == 0 ? &empty_key : key, .len = key_len}, params)) {
    MaybeThrowMacError("Failed to initialize MAC", true);
    return nullptr;
  }
  const size_t output_size = context.getSize();
  if (has_output_length && output_size != output_length) {
    ERR_clear_error();
    ThrowNode("ERR_INVALID_ARG_VALUE", std::string("The property 'options.outputLength' was not honored by MAC ") + name);
    return nullptr;
  }
  if (!has_output_length && output_size == 0) {
    ERR_clear_error();
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "MAC did not report an output size");
    return nullptr;
  }
  out[0] = result.cache_id;
  out[1] = static_cast<int32_t>(output_size);
  return context.release();
}

/** Mac::MacUpdate: 1, or 0 after recording the OpenSSL error, if there is one. */
EXPORT(oc_mac_update) int oc_mac_update(EVP_MAC_CTX* ctx, const void* data, size_t len) {
  if (len == 0) return 1;
  if (EVP_MAC_update(ctx, static_cast<const unsigned char*>(data), len) == 1) return 1;
  MaybeThrowMacError("Failed to update MAC", false);
  return 0;
}

/** FinalizeMac: 1 with the MAC in oc_out, or 0 after recording the error. */
EXPORT(oc_mac_final) int oc_mac_final(EVP_MAC_CTX* ctx, size_t output_size, int has_output_length) {
  ncrypto::EVPMacCtxPointer context(ctx);
  ncrypto::DataPointer result = context.final(output_size);
  context.release();
  if (!result) {
    MaybeThrowMacError("Failed to finalize MAC", true);
    return 0;
  }
  if (has_output_length && result.size() != output_size) {
    ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "MAC returned an unexpected output length");
    return 0;
  }
  SetOut(std::move(result));
  return 1;
}

EXPORT(oc_mac_free) void oc_mac_free(EVP_MAC_CTX* ctx) { EVP_MAC_CTX_free(ctx); }
