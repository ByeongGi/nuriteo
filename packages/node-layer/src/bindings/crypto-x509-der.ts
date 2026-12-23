// The structured X.509 accessors Node 26 added (crypto_x509.cc's Version, SubjectName, IssuerName,
// Extensions, Tbs, Signature, over ncrypto's X509View::getVersion and inspect*), read from the
// certificate's DER (the snapshot the handle keeps, which OpenSSL parsed successfully). Each returns
// undefined where C++ returns nothing (lib/ then throws ERR_CRYPTO_INVALID_X509_CERTIFICATE).
type ToBuffer = (bytes: Uint8Array) => Uint8Array;

/** One DER TLV: its tag byte, the whole encoding, and the content. */
type Tlv = { readonly tag: number; readonly encoded: Uint8Array; readonly content: Uint8Array };

/** ASN1_get_object for a definite-length, single-byte-tag TLV at the start of `input`. */
function readTlv(input: Uint8Array): Tlv | undefined {
  if (input.byteLength < 2) return undefined;
  const tag = input[0] ?? 0;
  if ((tag & 0x1f) === 0x1f) return undefined;
  let length = input[1] ?? 0;
  let header = 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count === 0 || count > 4 || input.byteLength < 2 + count) return undefined;
    length = 0;
    for (let i = 0; i < count; i += 1) length = length * 256 + (input[2 + i] ?? 0);
    header += count;
  }
  if (length > input.byteLength - header) return undefined;
  return { tag, encoded: input.subarray(0, header + length), content: input.subarray(header, header + length) };
}

/** The TLVs a constructed value's content holds, in order; undefined if they do not tile it. */
function children(content: Uint8Array): Tlv[] | undefined {
  const out: Tlv[] = [];
  for (let at = 0; at < content.byteLength;) {
    const tlv = readTlv(content.subarray(at));
    if (tlv === undefined) return undefined;
    out.push(tlv);
    at += tlv.encoded.byteLength;
  }
  return out;
}

const SEQUENCE = 0x30;
const SET = 0x31;

/** The certificate's [tbs, signatureAlgorithm, signatureValue], the outer SEQUENCE spanning all of `der`. */
function certificateParts(der: Uint8Array): { tbs: Tlv; algorithm: Tlv; signature: Tlv } | undefined {
  const outer = readTlv(der);
  if (outer === undefined || outer.tag !== SEQUENCE || outer.encoded.byteLength !== der.byteLength) return undefined;
  const parts = children(outer.content);
  if (parts === undefined || parts.length < 3) return undefined;
  const [tbs, algorithm, signature] = parts as [Tlv, Tlv, Tlv];
  if (tbs.tag !== SEQUENCE || algorithm.tag !== SEQUENCE || signature.tag !== 0x03) return undefined;
  return { tbs, algorithm, signature };
}

/** TBSCertificate's fields by name: version?, serial, signature, issuer, validity, subject, spki, then [1]/[2]/[3]. */
function tbsFields(
  der: Uint8Array
): { version: Tlv | undefined; issuer: Tlv; subject: Tlv; extensions: Tlv | undefined } | undefined {
  const parts = certificateParts(der);
  if (parts === undefined) return undefined;
  const fields = children(parts.tbs.content);
  if (fields === undefined) return undefined;
  let at = 0;
  const version = fields[0]?.tag === 0xa0 ? fields[at++] : undefined;
  const [, , issuer, , subject] = fields.slice(at, at + 6);
  if (issuer?.tag !== SEQUENCE || subject?.tag !== SEQUENCE) return undefined;
  const extensions = fields.slice(at + 6).find((field) => field.tag === 0xa3);
  return { version, issuer, subject, extensions };
}

/** OBJ_obj2txt(..., no_name = 1): the dotted OID. */
function oidText(content: Uint8Array): string | undefined {
  if (content.byteLength === 0) return undefined;
  const arcs: bigint[] = [];
  let value = 0n;
  for (let i = 0; i < content.byteLength; i += 1) {
    const byte = content[i] ?? 0;
    value = (value << 7n) | BigInt(byte & 0x7f);
    if ((byte & 0x80) === 0) {
      arcs.push(value);
      value = 0n;
    } else if (i === content.byteLength - 1) {
      return undefined;
    }
  }
  const first = arcs[0] ?? 0n;
  const head = first < 40n ? [0n, first] : first < 80n ? [1n, first - 40n] : [2n, first - 80n];
  return [...head, ...arcs.slice(1)].join(".");
}

const latin1 = (bytes: Uint8Array): string => {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return text;
};

/** CanConvertNameValueToUtf8 then ASN1_STRING_to_UTF8: the value as text, null when it is not a string type, undefined when it fails. */
function nameValue(value: Tlv): string | null | undefined {
  const bytes = value.content;
  switch (value.tag) {
    case 0x0c: // UTF8String
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        return undefined;
      }
    case 0x12: // NumericString
    case 0x13: // PrintableString
    case 0x14: // T61String, read as Latin-1
    case 0x16: // IA5String
    case 0x17: // UTCTime
    case 0x18: // GeneralizedTime
    case 0x1a: // VisibleString (ISO646)
      return latin1(bytes);
    case 0x1e: {
      // BMPString: UCS-2 big-endian.
      if (bytes.byteLength % 2 !== 0) return undefined;
      let text = "";
      for (let i = 0; i < bytes.byteLength; i += 2) {
        const unit = ((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0);
        if (unit >= 0xd800 && unit <= 0xdfff) return undefined;
        text += String.fromCharCode(unit);
      }
      return text;
    }
    case 0x1c: {
      // UniversalString: UCS-4 big-endian.
      if (bytes.byteLength % 4 !== 0) return undefined;
      let text = "";
      for (let i = 0; i < bytes.byteLength; i += 4) {
        const point =
          (((bytes[i] ?? 0) << 24) >>> 0) +
          ((bytes[i + 1] ?? 0) << 16) +
          ((bytes[i + 2] ?? 0) << 8) +
          (bytes[i + 3] ?? 0);
        if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) return undefined;
        text += String.fromCodePoint(point);
      }
      return text;
    }
    default:
      return null;
  }
}

/** X509View::getVersion: X509_get_version + 1, for versions 1 to 3. */
export function version(der: Uint8Array): number | undefined {
  const fields = tbsFields(der);
  if (fields === undefined) return undefined;
  if (fields.version === undefined) return 1;
  const integer = readTlv(fields.version.content);
  if (
    integer === undefined ||
    integer.tag !== 0x02 ||
    integer.content.byteLength === 0 ||
    integer.content.byteLength > 4
  )
    return undefined;
  let value = 0;
  for (const byte of integer.content) value = value * 256 + byte;
  if ((integer.content[0] ?? 0) & 0x80) return undefined;
  return value <= 2 ? value + 1 : undefined;
}

/** CreateName over InspectName: { raw, rdns: [[{ oid, value? }, ...], ...] }. */
export function name(der: Uint8Array, subject: boolean, toBuffer: ToBuffer): unknown {
  const fields = tbsFields(der);
  const tlv = fields === undefined ? undefined : subject ? fields.subject : fields.issuer;
  if (tlv === undefined) return undefined;
  const sets = children(tlv.content);
  if (sets === undefined) return undefined;
  const rdns: unknown[] = [];
  for (const set of sets) {
    if (set.tag !== SET) return undefined;
    const attributes = children(set.content);
    if (attributes === undefined || attributes.length === 0) return undefined;
    const group: unknown[] = [];
    for (const attribute of attributes) {
      const parts = attribute.tag === SEQUENCE ? children(attribute.content) : undefined;
      if (parts === undefined || parts.length !== 2 || parts[0]?.tag !== 0x06) return undefined;
      const oid = oidText(parts[0].content);
      if (oid === undefined) return undefined;
      const text = nameValue(parts[1] as Tlv);
      if (text === undefined) return undefined;
      const output: Record<string, unknown> = { oid };
      if (text !== null) output["value"] = text;
      group.push(output);
    }
    rdns.push(group);
  }
  return { raw: toBuffer(tlv.encoded.slice()), rdns };
}

/** CreateRawExtensions over InspectExtensions: [{ oid, critical, value }]. */
export function extensions(der: Uint8Array, toBuffer: ToBuffer): unknown {
  const fields = tbsFields(der);
  if (fields === undefined) return undefined;
  if (fields.extensions === undefined) return [];
  const sequence = readTlv(fields.extensions.content);
  const list = sequence?.tag === SEQUENCE ? children(sequence.content) : undefined;
  if (list === undefined) return undefined;
  const output: unknown[] = [];
  for (const extension of list) {
    const parts = extension.tag === SEQUENCE ? children(extension.content) : undefined;
    if (parts === undefined || parts.length < 2 || parts[0]?.tag !== 0x06) return undefined;
    const oid = oidText(parts[0].content);
    if (oid === undefined) return undefined;
    let critical = false;
    let value = parts[1] as Tlv;
    if (value.tag === 0x01) {
      critical = (value.content[0] ?? 0) !== 0;
      const next = parts[2];
      if (next === undefined) return undefined;
      value = next;
    }
    if (value.tag !== 0x04) return undefined;
    output.push({ oid, critical, value: toBuffer(value.content.slice()) });
  }
  return output;
}

/** GetExactTbs: the TBSCertificate's exact encoding. */
export function tbs(der: Uint8Array, toBuffer: ToBuffer): unknown {
  const parts = certificateParts(der);
  return parts === undefined ? undefined : toBuffer(parts.tbs.encoded.slice());
}

/** CreateSignature: { algorithm: { oid, parameters? }, value }, for a signature with no unused bits. */
export function signature(der: Uint8Array, toBuffer: ToBuffer): unknown {
  const parts = certificateParts(der);
  if (parts === undefined) return undefined;
  const bits = parts.signature.content;
  if (bits.byteLength === 0 || (bits[0] ?? 0) !== 0) return undefined;
  const algorithmParts = children(parts.algorithm.content);
  if (algorithmParts === undefined || algorithmParts.length === 0 || algorithmParts[0]?.tag !== 0x06) return undefined;
  const oid = oidText(algorithmParts[0].content);
  if (oid === undefined) return undefined;
  const algorithm: Record<string, unknown> = { oid };
  const parameters = algorithmParts[1];
  if (parameters !== undefined) algorithm["parameters"] = toBuffer(parameters.encoded.slice());
  return { algorithm, value: toBuffer(bits.subarray(1).slice()) };
}
