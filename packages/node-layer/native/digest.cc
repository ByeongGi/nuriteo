// The parts of Node's src/crypto/crypto_hash.cc and crypto_hmac.cc below V8, over ncrypto and
// OpenSSL's EVP digests: the EVP_MD cache GetDigestImplementation keeps, getHashes, Hash, Hmac,
// oneShotDigest, HashJob, and HmacJob. src/bindings/crypto.ts calls these.
#include <cstring>
#include <memory>
#include <string>
#include <vector>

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
