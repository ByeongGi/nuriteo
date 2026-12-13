// The parts of Node's src/crypto/crypto_hash.cc and crypto_hmac.cc below V8, over ncrypto and
// OpenSSL's EVP digests: the EVP_MD cache GetDigestImplementation keeps, getHashes, Hash, Hmac,
// oneShotDigest, HashJob, and HmacJob. src/bindings/crypto.ts calls these.
#include <cstring>
#include <map>
#include <string>
#include <vector>

#include "glue.h"

using ncrypto::DataPointer;
using ncrypto::EVPMDCtxPointer;
using ncrypto::HMACCtxPointer;

using namespace glue;

namespace {

/** Environment's evp_md_cache and alias_to_md_id_map. */
std::vector<EVP_MD*> g_md_cache;
std::map<std::string, int32_t> g_alias_to_md_id;
/** Environment's supported_hash_algorithms. */
std::vector<std::string> g_supported;

void PushAliases(const char* name, void* data) { static_cast<std::vector<std::string>*>(data)->push_back(name); }

struct MaybeCachedMD {
  EVP_MD* explicit_md = nullptr;
  const EVP_MD* implicit_md = nullptr;
  int32_t cache_id = -1;
};

/** FetchAndMaybeCacheMD. */
MaybeCachedMD FetchAndMaybeCacheMD(const char* search_name) {
  const EVP_MD* implicit_md = ncrypto::getDigestByName(search_name);
  if (!implicit_md) return {nullptr, nullptr, -1};
  const char* real_name = EVP_MD_get0_name(implicit_md);
  if (!real_name) return {nullptr, implicit_md, -1};
  auto it = g_alias_to_md_id.find(real_name);
  if (it != g_alias_to_md_id.end()) return {g_md_cache[it->second], implicit_md, it->second};
  EVP_MD* explicit_md = EVP_MD_fetch(nullptr, real_name, nullptr);
  if (!explicit_md) return {nullptr, implicit_md, -1};
  g_md_cache.push_back(explicit_md);
  const int32_t id = static_cast<int32_t>(g_md_cache.size() - 1);
  std::vector<std::string> aliases;
  EVP_MD_names_do_all(explicit_md, PushAliases, &aliases);
  for (const auto& alias : aliases) g_alias_to_md_id.emplace(alias, id);
  g_alias_to_md_id.emplace(search_name, id);
  return {explicit_md, implicit_md, id};
}

void SaveSupportedHashAlgorithmsAndCacheMD(const EVP_MD*, const char* from, const char*, void*) {
  if (!from) return;
  if (FetchAndMaybeCacheMD(from).explicit_md) g_supported.push_back(from);
}

}  // namespace

/**
 * GetDigestImplementation without a cached id: the EVP_MD for `name`, or null. `id` receives the
 * cache id, -1 when the digest is not cached.
 */
EXPORT(oc_dg_lookup) const EVP_MD* oc_dg_lookup(const char* name, int32_t* id) {
  auto result = FetchAndMaybeCacheMD(name);
  if (result.cache_id != -1) g_alias_to_md_id.emplace(name, result.cache_id);
  *id = result.cache_id;
  return result.explicit_md ? result.explicit_md : result.implicit_md;
}

/** GetCachedMDByID. */
EXPORT(oc_dg_cached) const EVP_MD* oc_dg_cached(uint32_t id) { return id < g_md_cache.size() ? g_md_cache[id] : nullptr; }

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
  if (g_supported.empty()) EVP_MD_do_all_sorted(SaveSupportedHashAlgorithmsAndCacheMD, nullptr);
  ERR_clear_error();
  std::string names;
  for (const auto& name : g_supported) {
    names += name;
    names.push_back('\0');
  }
  SetOut(names);
}

/** GetCachedAliases: alias, NUL, decimal id, NUL, for each, in oc_out. */
EXPORT(oc_dg_cached_aliases) void oc_dg_cached_aliases() {
  std::string text;
  for (const auto& [alias, id] : g_alias_to_md_id) {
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

/** Hmac::HmacInit after the digest lookup: the context, or null after recording the error. */
EXPORT(oc_dg_hmac_new) HMAC_CTX* oc_dg_hmac_new(const EVP_MD* md, const void* key, size_t key_len) {
  auto ctx = HMACCtxPointer::New();
  if (!ctx.init({.data = key_len == 0 ? "" : key, .len = key_len}, md)) {
    ThrowCrypto(ERR_get_error());
    return nullptr;
  }
  return ctx.release();
}

EXPORT(oc_dg_hmac_update) int oc_dg_hmac_update(HMAC_CTX* ctx, const void* data, size_t len) {
  return HMAC_Update(ctx, static_cast<const unsigned char*>(data), len) == 1 ? 1 : 0;
}

/** Hmac::HmacDigest: 1 with the MAC in oc_out, 0 after recording the error. The binding frees the context after. */
EXPORT(oc_dg_hmac_digest) int oc_dg_hmac_digest(HMAC_CTX* ctx) {
  unsigned char md_value[EVP_MAX_MD_SIZE];
  unsigned int len = sizeof(md_value);
  if (!HMAC_Final(ctx, md_value, &len)) {
    ThrowCrypto(ERR_get_error(), "Failed to finalize HMAC");
    return 0;
  }
  SetOut(md_value, len);
  return 1;
}

EXPORT(oc_dg_hmac_free) void oc_dg_hmac_free(HMAC_CTX* ctx) { HMAC_CTX_free(ctx); }
