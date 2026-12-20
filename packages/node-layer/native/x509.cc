// src/crypto/crypto_x509.cc below V8, for src/bindings/crypto-x509.ts: X509Certificate's accessors
// over an X509 the binding holds by pointer, and X509ToObject's legacy object as a glue::Record.
// GetPeerCert's chain walk (crypto_common.cc) is here too, for tls_wrap.
#include <arpa/inet.h>

#include <algorithm>
#include <array>
#include <cinttypes>
#include <cstring>
#include <limits>
#include <string>
#include <vector>

#include <openssl/pkcs12.h>

#include "glue.h"

using glue::KeyData;
using glue::Record;
using ncrypto::BIOPointer;
using ncrypto::BignumPointer;
using ncrypto::ClearErrorOnReturn;
using ncrypto::DataPointer;
using ncrypto::Digest;
using ncrypto::ECKeyPointer;
using ncrypto::X509Name;
using ncrypto::X509Pointer;
using ncrypto::X509View;

namespace {

bool BioOut(const BIOPointer& bio) {
  if (!bio) return false;
  BUF_MEM* mem = bio;
  if (mem == nullptr) return false;
  glue::SetOut(mem->data, mem->length);
  return true;
}

std::string BioString(const BIOPointer& bio) {
  BUF_MEM* mem = bio ? static_cast<BUF_MEM*>(bio) : nullptr;
  return mem == nullptr ? std::string() : std::string(mem->data, mem->length);
}

std::string Upper(std::string_view text) {
  std::string out(text);
  std::transform(out.begin(), out.end(), out.begin(), [](char c) { return c >= 'a' && c <= 'z' ? static_cast<char>(c - 'a' + 'A') : c; });
  return out;
}

void BioField(Record& r, const BIOPointer& bio) {
  BUF_MEM* mem = bio ? static_cast<BUF_MEM*>(bio) : nullptr;
  if (mem == nullptr) r.undefined();
  else r.utf8(std::string_view(mem->data, mem->length));
}

void NameField(Record& r, const X509Name& name) {
  // GetX509NameObject: one property per name, an array when a name repeats.
  std::vector<std::pair<std::string, std::vector<std::string>>> entries;
  if (name) {
    for (auto entry : name) {
      // An entry OpenSSL cannot inspect (Node throws there) and a value without a UTF-8 form are left out.
      if (!entry.has_value() || !entry->value.has_value()) continue;
      const auto& key = entry->key;
      const auto& value = *entry->value;
      auto found = std::find_if(entries.begin(), entries.end(), [&](const auto& item) { return item.first == key; });
      if (found == entries.end()) entries.push_back({key, {value}});
      else found->second.push_back(value);
    }
  }
  r.object(static_cast<uint32_t>(entries.size()));
  for (const auto& [key, values] : entries) {
    r.utf8(key);
    if (values.size() == 1) {
      r.utf8(values[0]);
      continue;
    }
    r.array(static_cast<uint32_t>(values.size()));
    for (const auto& value : values) r.utf8(value);
  }
}

void FingerprintField(Record& r, const X509View& cert, const Digest& digest) {
  auto fingerprint = cert.getFingerprint(digest);
  if (fingerprint.has_value()) r.latin1(*fingerprint);
  else r.undefined();
}

void KeyUsageField(Record& r, const X509View& cert) {
  std::vector<std::string> usages;
  if (!cert.enumUsages([&](std::string_view usage) { usages.emplace_back(usage); })) {
    r.undefined();
    return;
  }
  r.array(static_cast<uint32_t>(usages.size()));
  for (const auto& usage : usages) r.latin1(usage);
}

void SerialField(Record& r, const X509View& cert) {
  if (auto serial = cert.getSerialNumber()) r.utf8(Upper(static_cast<const char*>(serial.get())));
  else r.undefined();
}

void DerField(Record& r, const X509View& cert) {
  auto bio = cert.toDER();
  BUF_MEM* mem = bio ? static_cast<BUF_MEM*>(bio) : nullptr;
  if (mem == nullptr) r.undefined();
  else r.buffer(mem->data, mem->length);
}

/** X509ToObject, with its 19 properties in the DictionaryTemplate's order. */
void LegacyObject(Record& r, const X509View& cert) {
  r.object(19);
  r.utf8("subject");
  NameField(r, cert.getSubjectName());
  r.utf8("issuer");
  NameField(r, cert.getIssuerName());
  r.utf8("subjectaltname");
  {
    // GetSubjectAltNameString's kReturnLegacySentinel: a present SAN that cannot be formatted is
    // "DNS:", so hostname verification cannot fall back to the common name.
    bool has_extension = false;
    auto san = cert.getSubjectAltName(&has_extension);
    if (!san && has_extension) r.utf8("DNS:");
    else BioField(r, san);
  }
  r.utf8("infoAccess");
  BioField(r, cert.getInfoAccess());
  r.utf8("ca");
  r.boolean(cert.isCA());

  Record modulus, exponent, pubkey, bits, asn1Curve, nistCurve;
  modulus.undefined();
  exponent.undefined();
  pubkey.undefined();
  bits.undefined();
  asn1Curve.undefined();
  nistCurve.undefined();
  cert.ifRsa([&](const ncrypto::Rsa& rsa) {
    auto pub_key = rsa.getPublicKey();
    modulus = Record();
    BioField(modulus, BIOPointer::New(pub_key.n));
    exponent = Record();
    // GetExponentString: "0x" and BN_print.
    if (pub_key.e == nullptr) {
      exponent.undefined();
    } else {
      ncrypto::MarkPopErrorOnReturn mark_pop_error_on_return;
      auto bio = BIOPointer::NewMem();
      if (!BIOPointer::WriteAll(bio, "0x") || BN_print(bio.get(), pub_key.e) != 1) exponent.undefined();
      else BioField(exponent, bio);
    }
    // GetPubKey: Rsa::derPublicKey.
    pubkey = Record();
    auto der = rsa.derPublicKey();
    BUF_MEM* der_mem = der ? static_cast<BUF_MEM*>(der) : nullptr;
    if (der_mem == nullptr) pubkey.buffer("", 0);
    else pubkey.buffer(der_mem->data, der_mem->length);
    bits = Record();
    bits.int32(BignumPointer::GetBitCount(pub_key.n));
    return true;
  });
  cert.ifEc([&](const ncrypto::Ec& ec) {
    const auto group = ec.getGroup();
    pubkey = Record();
    const auto point = ec.getPublicKey();
    if (point == nullptr) {
      pubkey.undefined();
    } else {
      point_conversion_form_t form = ec.getPointConversionForm();
      size_t len = EC_POINT_point2oct(group, point, form, nullptr, 0, nullptr);
      std::string out(len, '\0');
      len = EC_POINT_point2oct(group, point, form, reinterpret_cast<unsigned char*>(out.data()), len, nullptr);
      pubkey.buffer(out.data(), len);
    }
    bits = Record();
    int order_bits = group == nullptr ? 0 : EC_GROUP_order_bits(group);
    if (order_bits > 0) bits.int32(order_bits);
    else bits.undefined();
    const int nid = ec.getCurve();
    if (nid != 0) {
      const char* sn = OBJ_nid2sn(nid);
      const char* nist = EC_curve_nid2nist(nid);
      asn1Curve = Record();
      if (sn != nullptr && *sn != '\0') asn1Curve.latin1(sn);
      else asn1Curve.undefined();
      nistCurve = Record();
      if (nist != nullptr && *nist != '\0') nistCurve.latin1(nist);
      else nistCurve.undefined();
    }
    return true;
  });

  r.utf8("modulus");
  r.text() += modulus.text();
  r.utf8("exponent");
  r.text() += exponent.text();
  r.utf8("pubkey");
  r.text() += pubkey.text();
  r.utf8("bits");
  r.text() += bits.text();
  r.utf8("valid_from");
  BioField(r, cert.getValidFrom());
  r.utf8("valid_to");
  BioField(r, cert.getValidTo());
  r.utf8("fingerprint");
  FingerprintField(r, cert, Digest::SHA1);
  r.utf8("fingerprint256");
  FingerprintField(r, cert, Digest::SHA256);
  r.utf8("fingerprint512");
  FingerprintField(r, cert, Digest::SHA512);
  r.utf8("ext_key_usage");
  KeyUsageField(r, cert);
  r.utf8("serialNumber");
  SerialField(r, cert);
  r.utf8("raw");
  DerField(r, cert);
  r.utf8("asn1Curve");
  r.text() += asn1Curve.text();
  r.utf8("nistCurve");
  r.text() += nistCurve.text();
}

enum Text {
  kSubject = 0,
  kSubjectAltName = 1,
  kIssuer = 2,
  kInfoAccess = 3,
  kValidFrom = 4,
  kValidTo = 5,
  kSignatureAlgorithm = 6,
  kSignatureAlgorithmOid = 7,
  kSerialNumber = 8,
  kFingerprint = 9,
  kFingerprint256 = 10,
  kFingerprint512 = 11,
  kPem = 12,
  kRaw = 13,
};

}  // namespace

/** Parse: an X509 the binding owns, or null after recording ThrowCryptoError's error. */
EXPORT(oc_x509_parse) X509* oc_x509_parse(const unsigned char* data, size_t len) {
  auto result = X509Pointer::Parse(ncrypto::Buffer<const unsigned char>{.data = data, .len = len});
  if (!result.value) {
    glue::ThrowCrypto(result.error.value_or(0));
    return nullptr;
  }
  return result.value.release();
}

EXPORT(oc_x509_free) void oc_x509_free(X509* cert) { X509_free(cert); }

/**
 * The string or bytes accessors: 1 with the value in oc_out, 0 for undefined, -1 after recording an
 * error (a subjectAltName that cannot be formatted). Strings are
 * UTF-8 except the fingerprints, which are one-byte, as crypto_x509.cc makes them.
 */
EXPORT(oc_x509_text) int oc_x509_text(const X509* cert, int which) {
  X509View view(cert);
  switch (which) {
    case kSubject:
      return BioOut(view.getSubject()) ? 1 : 0;
    case kSubjectAltName: {
      // GetSubjectAltNameString: absent is undefined; present but unformattable throws.
      bool has_extension = false;
      auto san = view.getSubjectAltName(&has_extension);
      if (!san && has_extension) {
        glue::ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Failed to format subject alternative name");
        return -1;
      }
      return BioOut(san) ? 1 : 0;
    }
    case kIssuer:
      return BioOut(view.getIssuer()) ? 1 : 0;
    case kInfoAccess:
      return BioOut(view.getInfoAccess()) ? 1 : 0;
    case kValidFrom:
      return BioOut(view.getValidFrom()) ? 1 : 0;
    case kValidTo:
      return BioOut(view.getValidTo()) ? 1 : 0;
    case kSignatureAlgorithm: {
      auto algo = view.getSignatureAlgorithm();
      if (!algo.has_value()) return 0;
      glue::SetOut(algo->data(), algo->size());
      return 1;
    }
    case kSignatureAlgorithmOid: {
      auto oid = view.getSignatureAlgorithmOID();
      if (!oid.has_value()) return 0;
      glue::SetOut(*oid);
      return 1;
    }
    case kSerialNumber: {
      auto serial = view.getSerialNumber();
      if (!serial) return 0;
      glue::SetOut(Upper(static_cast<const char*>(serial.get())));
      return 1;
    }
    case kFingerprint:
    case kFingerprint256:
    case kFingerprint512: {
      const Digest& digest = which == kFingerprint ? Digest::SHA1 : which == kFingerprint256 ? Digest::SHA256 : Digest::SHA512;
      auto fingerprint = view.getFingerprint(digest);
      if (!fingerprint.has_value()) return 0;
      glue::SetOut(*fingerprint);
      return 1;
    }
    case kPem:
      return BioOut(view.toPEM()) ? 1 : 0;
    case kRaw:
      return BioOut(view.toDER()) ? 1 : 0;
    default:
      return 0;
  }
}

/** validFromDate and validToDate: seconds since the epoch. */
EXPORT(oc_x509_time) double oc_x509_time(const X509* cert, int to) {
  X509View view(cert);
  const auto time = to ? view.getValidToTime() : view.getValidFromTime();
  return time.has_value() ? static_cast<double>(time.value()) : std::numeric_limits<double>::quiet_NaN();
}

/** keyUsage: 1 with the OIDs NUL-separated in oc_out, 0 for undefined. */
EXPORT(oc_x509_key_usage) int oc_x509_key_usage(const X509* cert) {
  std::string out;
  bool ok = X509View(cert).enumUsages([&](std::string_view usage) {
    out.append(usage);
    out.push_back('\0');
  });
  if (!ok) return 0;
  glue::SetOut(out);
  return 1;
}

/** publicKey: a public KeyData, or null after recording ThrowCryptoError's error. */
EXPORT(oc_x509_public_key) KeyData* oc_x509_public_key(const X509* cert) {
  auto result = X509View(cert).getPublicKey();
  if (!result.value) {
    glue::ThrowCrypto(result.error.value_or(0));
    return nullptr;
  }
  return glue::NewKey(glue::kKeyTypePublic, std::move(result.value));
}

EXPORT(oc_x509_check_ca) int oc_x509_check_ca(const X509* cert) { return X509View(cert).isCA() ? 1 : 0; }

EXPORT(oc_x509_check_issued) int oc_x509_check_issued(const X509* cert, const X509* issuer) {
  return X509View(cert).isIssuedBy(X509View(issuer)) ? 1 : 0;
}

EXPORT(oc_x509_check_private_key) int oc_x509_check_private_key(const X509* cert, const KeyData* key) {
  return X509View(cert).checkPrivateKey(key->pkey) ? 1 : 0;
}

/** verify (CheckPublicKey). */
EXPORT(oc_x509_verify) int oc_x509_verify(const X509* cert, const KeyData* key) {
  return X509View(cert).checkPublicKey(key->pkey) ? 1 : 0;
}

/**
 * checkHost (which 0), checkEmail (1), checkIP (2): 1 on a match (checkHost leaves the matched
 * name in oc_out, empty when OpenSSL gave none), 0 for no match, -1 for an invalid name, -2 when
 * the check failed.
 */
EXPORT(oc_x509_check) int oc_x509_check(const X509* cert, int which, const char* name, size_t len, uint32_t flags) {
  X509View view(cert);
  // Utf8Value is NUL-terminated, and X509_check_ip_asc reads up to the NUL.
  const std::string owned(name, len);
  std::string_view text(owned);
  DataPointer peername;
  X509View::CheckMatch match;
  switch (which) {
    case 0:
      match = view.checkHost(text, flags, &peername);
      break;
    case 1:
      match = view.checkEmail(text, flags);
      break;
    default: {
      // CheckIP: a literal IPv4 or IPv6 address (uv_inet_pton), without a zone.
      std::array<unsigned char, 16> address{};
      size_t length = 0;
      if (text.find('\0') != std::string_view::npos || text.find('%') != std::string_view::npos) {
        match = X509View::CheckMatch::INVALID_NAME;
      } else if (inet_pton(AF_INET, owned.c_str(), address.data()) == 1) {
        length = 4;
      } else if (inet_pton(AF_INET6, owned.c_str(), address.data()) == 1) {
        length = 16;
      } else {
        match = X509View::CheckMatch::INVALID_NAME;
      }
      if (length != 0) match = view.checkIp({.data = address.data(), .len = length}, flags);
      break;
    }
  }
  switch (match) {
    case X509View::CheckMatch::MATCH:
      if (peername) glue::SetOut(peername.get(), peername.size());
      else glue::SetOut("", 0);
      return 1;
    case X509View::CheckMatch::NO_MATCH:
      return 0;
    case X509View::CheckMatch::INVALID_NAME:
      return -1;
    default:
      return -2;
  }
}

/** toLegacy (X509Certificate::toObject): the legacy object as a Record in oc_out. */
EXPORT(oc_x509_legacy) int oc_x509_legacy(const X509* cert) {
  ClearErrorOnReturn clear_error_on_return;
  Record r;
  LegacyObject(r, X509View(cert));
  r.emit();
  return 1;
}

/** Another reference to the same certificate, for a second handle (X509_up_ref). */
EXPORT(oc_x509_ref) X509* oc_x509_ref(X509* cert) {
  X509_up_ref(cert);
  return cert;
}

/**
 * crypto_pkcs12.cc's ParsePKCS12 (over ParsePKCS12Bundle): 1 with oc_out holding u32s: the private
 * KeyData (0 for none), the X509 (0 for none), then one up-referenced X509 per further certificate.
 * 0 after recording ParsePKCS12's error. `pass_len` < 0 is no passphrase; the binding has rejected
 * a passphrase containing NUL.
 */
EXPORT(oc_pkcs12_parse) int oc_pkcs12_parse(const char* data, size_t len, const char* pass, int pass_len) {
  using PKCS12Pointer = ncrypto::DeleteFnPtr<PKCS12, PKCS12_free>;
  BIOPointer bio = BIOPointer::NewSecMem();
  if (bio && len > 0 && BIO_write(bio.get(), data, static_cast<int>(len)) != static_cast<int>(len)) bio.reset();
  if (!bio) {
    glue::ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Unable to read PKCS#12 data");
    return 0;
  }
  std::string pass_storage;
  if (pass_len >= 0) pass_storage.assign(pass_len > 0 ? pass : "", static_cast<size_t>(pass_len));
  if (pass_len >= 0 && pass_storage.find('\0') != std::string::npos) {
    glue::ThrowNode("ERR_INVALID_ARG_VALUE", "passphrase must not contain null bytes");
    return 0;
  }
  const char* passphrase = pass_len >= 0 ? pass_storage.c_str() : nullptr;

  ncrypto::ClearErrorOnReturn clear_error_on_return;
  PKCS12* p12_ptr = nullptr;
  if (!d2i_PKCS12_bio(bio.get(), &p12_ptr) || p12_ptr == nullptr) {
    glue::ThrowNode("ERR_CRYPTO_OPERATION_FAILED", "Input is not a valid PKCS#12 structure");
    return 0;
  }
  PKCS12Pointer p12(p12_ptr);
  EVP_PKEY* pkey_ptr = nullptr;
  X509* cert_ptr = nullptr;
  STACK_OF(X509)* ca_ptr = nullptr;
  if (!PKCS12_parse(p12.get(), passphrase, &pkey_ptr, &cert_ptr, &ca_ptr)) {
    const unsigned long err = ERR_get_error();  // NOLINT(runtime/int)
    if (ERR_GET_REASON(err) == ERR_R_UNSUPPORTED) {
      glue::ThrowNode("ERR_CRYPTO_UNSUPPORTED_OPERATION", "PKCS#12 bundle uses an unsupported algorithm; it may require the OpenSSL legacy provider");
      return 0;
    }
    ERR_clear_error();  // ParsePKCS12Bundle's ClearErrorOnReturn has run when ParsePKCS12 throws.
    glue::ThrowCrypto(static_cast<uint32_t>(err), "Unable to parse PKCS#12 data");
    return 0;
  }
  ncrypto::EVPKeyPointer key(pkey_ptr);
  X509Pointer cert(cert_ptr);
  ncrypto::StackOfX509 ca(ca_ptr);

  std::vector<uint32_t> out;
  out.push_back(key ? static_cast<uint32_t>(reinterpret_cast<uintptr_t>(glue::NewKey(glue::kKeyTypePrivate, std::move(key)))) : 0);
  out.push_back(static_cast<uint32_t>(reinterpret_cast<uintptr_t>(cert.release())));
  const int ca_count = ca ? sk_X509_num(ca.get()) : 0;
  for (int i = 0; i < ca_count; i++) {
    X509* x = sk_X509_value(ca.get(), i);
    if (x == nullptr) continue;
    X509_up_ref(x);
    out.push_back(static_cast<uint32_t>(reinterpret_cast<uintptr_t>(x)));
  }
  std::string bytes;
  for (uint32_t value : out) {
    for (int i = 0; i < 4; i++) bytes.push_back(static_cast<char>((value >> (8 * i)) & 0xff));
  }
  glue::SetOut(bytes);
  return 1;
}
