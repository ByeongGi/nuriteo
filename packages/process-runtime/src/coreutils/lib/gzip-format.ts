/**
 * The gzip file format (RFC 1952) over DEFLATE (RFC 1951), for `gzip`, `gunzip`, `zcat` and
 * `tar -z`. Decompression is this module's own streaming inflater, so a reader knows where each
 * member ends, checks its CRC and length as GNU gzip does, and keeps only a window in memory.
 * Compression uses fflate's DEFLATE encoder; the member header and trailer are written here.
 */
import { Deflate } from "fflate";

// ---- CRC-32 (the gzip trailer's), slicing by eight ----

const CRC_TABLES = (() => {
  const tables = new Int32Array(8 * 256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    tables[n] = c;
  }
  for (let n = 0; n < 256; n += 1) {
    let c = tables[n] as number;
    for (let t = 1; t < 8; t += 1) {
      c = (tables[c & 0xff] as number) ^ (c >>> 8);
      tables[t * 256 + n] = c;
    }
  }
  return tables;
})();

/** Continues `crc` (start with 0) over `data`. */
export function crc32(crc: number, data: Uint8Array): number {
  const t = CRC_TABLES;
  let c = ~crc;
  let at = 0;
  const end = data.length;
  for (; at + 8 <= end; at += 8) {
    c ^=
      (data[at] as number) |
      ((data[at + 1] as number) << 8) |
      ((data[at + 2] as number) << 16) |
      ((data[at + 3] as number) << 24);
    c =
      (t[1792 + (c & 0xff)] as number) ^
      (t[1536 + ((c >>> 8) & 0xff)] as number) ^
      (t[1280 + ((c >>> 16) & 0xff)] as number) ^
      (t[1024 + (c >>> 24)] as number) ^
      (t[768 + (data[at + 4] as number)] as number) ^
      (t[512 + (data[at + 5] as number)] as number) ^
      (t[256 + (data[at + 6] as number)] as number) ^
      (t[data[at + 7] as number] as number);
  }
  for (; at < end; at += 1)
    c = (t[(c ^ (data[at] as number)) & 0xff] as number) ^ (c >>> 8);
  return ~c >>> 0;
}

// ---- input ----

/** Why decompression stopped, worded as GNU gzip words it after `gzip: NAME: `. */
export class GzipError extends Error {}

/** Bytes pulled from `next` (a chunk, or `undefined` at the end), with room to give some back. */
export class ByteSource {
  readonly #next: () => Uint8Array | undefined;
  #chunk: Uint8Array = new Uint8Array(0);
  #at = 0;
  #ended = false;

  constructor(next: () => Uint8Array | undefined) {
    this.#next = next;
  }

  /** Whether another byte is there, reading on if needed. */
  more(): boolean {
    while (this.#at >= this.#chunk.length) {
      if (this.#ended) return false;
      const chunk = this.#next();
      if (chunk === undefined) {
        this.#ended = true;
        return false;
      }
      this.#chunk = chunk;
      this.#at = 0;
    }
    return true;
  }

  /** The next byte, or -1 at the end. */
  byte(): number {
    if (this.#at >= this.#chunk.length && !this.more()) return -1;
    return this.#chunk[this.#at++] as number;
  }

  /** Up to `want` bytes, fewer only at the end. */
  read(want: number): Uint8Array {
    if (this.#at >= this.#chunk.length && !this.more())
      return new Uint8Array(0);
    const available = this.#chunk.length - this.#at;
    if (available >= want) {
      const out = this.#chunk.subarray(this.#at, this.#at + want);
      this.#at += want;
      return out;
    }
    const out = new Uint8Array(want);
    let filled = 0;
    while (filled < want && this.more()) {
      const take = Math.min(want - filled, this.#chunk.length - this.#at);
      out.set(this.#chunk.subarray(this.#at, this.#at + take), filled);
      this.#at += take;
      filled += take;
    }
    return filled === want ? out : out.subarray(0, filled);
  }

  /** The rest of the current chunk (pulling one if it is used up), or an empty array at the end. */
  chunk(): Uint8Array {
    if (!this.more()) return new Uint8Array(0);
    const out = this.#chunk.subarray(this.#at);
    this.#at = this.#chunk.length;
    return out;
  }

  /** Puts `bytes` back in front of what is left. */
  unread(bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    const rest = this.#chunk.subarray(this.#at);
    const joined = new Uint8Array(bytes.length + rest.length);
    joined.set(bytes);
    joined.set(rest, bytes.length);
    this.#chunk = joined;
    this.#at = 0;
  }
}

// ---- inflate ----

const LENGTH_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
  83, 99, 115, 131, 163, 195, 227, 258,
]);
const LENGTH_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5,
  5, 5, 0,
]);
const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769,
  1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
]);
const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11,
  11, 12, 12, 13, 13,
]);
const CLEN_ORDER = [
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];

/** A decoding table indexed by the next `bits` input bits (LSB first): `symbol << 4 | length`, 0 for no code. */
type Table = { readonly entries: Int32Array; readonly bits: number };

function buildTable(lengths: Uint8Array, count: number): Table {
  const counts = new Uint16Array(16);
  let max = 0;
  for (let i = 0; i < count; i += 1) {
    const length = lengths[i] as number;
    counts[length] = (counts[length] as number) + 1;
    if (length > max) max = length;
  }
  counts[0] = 0;
  // Over-subscribed code sets are invalid; incomplete ones occur (one distance code) and are allowed.
  let left = 1;
  for (let length = 1; length <= 15; length += 1) {
    left = (left << 1) - (counts[length] as number);
    if (left < 0)
      throw new GzipError("invalid compressed data--format violated");
  }
  const bits = Math.max(max, 1);
  const entries = new Int32Array(1 << bits);
  const next = new Uint16Array(16);
  let code = 0;
  for (let length = 1; length <= 15; length += 1) {
    code = (code + (counts[length - 1] as number)) << 1;
    next[length] = code;
  }
  for (let symbol = 0; symbol < count; symbol += 1) {
    const length = lengths[symbol] as number;
    if (length === 0) continue;
    const value = next[length] as number;
    next[length] = value + 1;
    // Reverse the code: DEFLATE sends Huffman codes most significant bit first into an LSB-first stream.
    let reversed = 0;
    for (let k = 0; k < length; k += 1)
      reversed |= ((value >> k) & 1) << (length - 1 - k);
    const entry = (symbol << 4) | length;
    for (let index = reversed; index < entries.length; index += 1 << length)
      entries[index] = entry;
  }
  return { entries, bits };
}

const FIXED_LITERALS = (() => {
  const lengths = new Uint8Array(288);
  lengths.fill(8, 0, 144);
  lengths.fill(9, 144, 256);
  lengths.fill(7, 256, 280);
  lengths.fill(8, 280, 288);
  return buildTable(lengths, 288);
})();
const FIXED_DISTANCES = buildTable(new Uint8Array(30).fill(5), 30);

const WINDOW = 32_768;
const FLUSH_AT = 4 * WINDOW;

/**
 * Inflates one raw DEFLATE stream from `source`, passing the output to `sink` in pieces. Returns
 * with `source` just past the stream's last byte (the bits it read ahead are given back).
 */
export function inflate(
  source: ByteSource,
  sink: (data: Uint8Array) => void,
): void {
  const out = new Uint8Array(FLUSH_AT + WINDOW + 258);
  let pos = 0;
  let flushed = 0;
  let bitbuf = 0;
  let bitcnt = 0;
  /** Zero bytes fed in past the end, so a final short code can be peeked; more than were consumed is an error. */
  let padding = 0;

  const need = (n: number): void => {
    while (bitcnt < n) {
      let byte = source.byte();
      if (byte < 0) {
        byte = 0;
        padding += 1;
      }
      bitbuf |= byte << bitcnt;
      bitcnt += 8;
    }
  };
  const bits = (n: number): number => {
    need(n);
    const value = bitbuf & ((1 << n) - 1);
    bitbuf >>>= n;
    bitcnt -= n;
    if (padding !== 0) checkEnd();
    return value;
  };
  const checkEnd = (): void => {
    if (padding * 8 > bitcnt) throw new GzipError("unexpected end of file");
  };
  const decode = (table: Table): number => {
    need(table.bits);
    const entry = table.entries[bitbuf & ((1 << table.bits) - 1)] as number;
    const length = entry & 15;
    if (length === 0)
      throw new GzipError("invalid compressed data--format violated");
    bitbuf >>>= length;
    bitcnt -= length;
    if (padding !== 0) checkEnd();
    return entry >> 4;
  };
  const flush = (): void => {
    if (pos > flushed) sink(out.slice(flushed, pos));
    flushed = pos;
    if (pos >= FLUSH_AT) {
      out.copyWithin(0, pos - WINDOW, pos);
      pos = WINDOW;
      flushed = WINDOW;
    }
  };

  const lengths = new Uint8Array(320);
  let last = 0;
  try {
    while (last === 0) {
      last = bits(1);
      const type = bits(2);
      if (type === 0) {
        bitbuf >>>= bitcnt & 7;
        bitcnt -= bitcnt & 7;
        const length = bits(16);
        const inverse = bits(16);
        checkEnd();
        if ((length ^ 0xffff) !== inverse)
          throw new GzipError("invalid compressed data--format violated");
        let remaining = length;
        // Whole bytes still in the bit buffer come first.
        while (remaining > 0 && bitcnt >= 8) {
          out[pos++] = bitbuf & 0xff;
          bitbuf >>>= 8;
          bitcnt -= 8;
          remaining -= 1;
        }
        while (remaining > 0) {
          if (pos >= FLUSH_AT) flush();
          const piece = source.read(
            Math.min(remaining, FLUSH_AT + WINDOW - pos),
          );
          if (piece.length === 0) throw new GzipError("unexpected end of file");
          out.set(piece, pos);
          pos += piece.length;
          remaining -= piece.length;
        }
        if (pos >= FLUSH_AT) flush();
        continue;
      }
      let literals: Table;
      let distances: Table;
      if (type === 1) {
        literals = FIXED_LITERALS;
        distances = FIXED_DISTANCES;
      } else if (type === 2) {
        const nlen = bits(5) + 257;
        const ndist = bits(5) + 1;
        const ncode = bits(4) + 4;
        if (nlen > 286 || ndist > 30)
          throw new GzipError("invalid compressed data--format violated");
        const codeLengths = new Uint8Array(19);
        for (let i = 0; i < ncode; i += 1)
          codeLengths[CLEN_ORDER[i] as number] = bits(3);
        const codeTable = buildTable(codeLengths, 19);
        lengths.fill(0);
        for (let i = 0; i < nlen + ndist;) {
          const symbol = decode(codeTable);
          if (symbol < 16) lengths[i++] = symbol;
          else {
            let repeat: number;
            let value = 0;
            if (symbol === 16) {
              if (i === 0)
                throw new GzipError("invalid compressed data--format violated");
              value = lengths[i - 1] as number;
              repeat = 3 + bits(2);
            } else if (symbol === 17) repeat = 3 + bits(3);
            else repeat = 11 + bits(7);
            if (i + repeat > nlen + ndist)
              throw new GzipError("invalid compressed data--format violated");
            lengths.fill(value, i, i + repeat);
            i += repeat;
          }
        }
        if (lengths[256] === 0)
          throw new GzipError("invalid compressed data--format violated");
        literals = buildTable(lengths.subarray(0, nlen), nlen);
        distances = buildTable(lengths.slice(nlen, nlen + ndist), ndist);
      } else throw new GzipError("invalid compressed data--format violated");

      for (;;) {
        const symbol = decode(literals);
        if (symbol < 256) {
          out[pos++] = symbol;
          if (pos >= FLUSH_AT) flush();
          continue;
        }
        if (symbol === 256) break;
        const index = symbol - 257;
        if (index >= 29)
          throw new GzipError("invalid compressed data--format violated");
        const length =
          (LENGTH_BASE[index] as number) + bits(LENGTH_EXTRA[index] as number);
        const code = decode(distances);
        if (code >= 30)
          throw new GzipError("invalid compressed data--format violated");
        const distance =
          (DIST_BASE[code] as number) + bits(DIST_EXTRA[code] as number);
        // Everything inflated so far, as far back as the window reaches.
        if (distance > pos)
          throw new GzipError("invalid compressed data--format violated");
        let from = pos - distance;
        if (distance >= length) {
          out.copyWithin(pos, from, from + length);
          pos += length;
        } else
          for (let k = 0; k < length; k += 1)
            out[pos++] = out[from++] as number;
        if (pos >= FLUSH_AT) flush();
      }
      checkEnd();
    }
    checkEnd();
  } catch (error) {
    // What was inflated before the damage still goes out, as GNU gzip writes it.
    if (error instanceof GzipError) flush();
    throw error;
  }
  flush();
  // Give back whole bytes read ahead (the rest of the last byte is padding).
  bitbuf >>>= bitcnt & 7;
  bitcnt -= bitcnt & 7;
  const back: number[] = [];
  for (; bitcnt >= 8; bitcnt -= 8, bitbuf >>>= 8) back.push(bitbuf & 0xff);
  source.unread(Uint8Array.from(back.slice(0, back.length - padding)));
}

// ---- gzip members ----

/** What a member's header says. */
export type MemberHeader = {
  readonly name: string | undefined;
  readonly mtime: number;
};

const FLAG_HCRC = 2;
const FLAG_EXTRA = 4;
const FLAG_NAME = 8;
const FLAG_COMMENT = 16;

function need(source: ByteSource, count: number): Uint8Array {
  const bytes = source.read(count);
  if (bytes.length < count) throw new GzipError("unexpected end of file");
  return bytes;
}

function zeroTerminated(source: ByteSource): string {
  let text = "";
  for (;;) {
    const byte = source.byte();
    if (byte < 0) throw new GzipError("unexpected end of file");
    if (byte === 0) return text;
    text += String.fromCharCode(byte);
  }
}

/** Reads a member's header after its two magic bytes. */
function readHeader(source: ByteSource): MemberHeader {
  const fixed = need(source, 8);
  if (fixed[0] !== 8)
    throw new GzipError(`unknown method ${fixed[0]} -- not supported`);
  const flags = fixed[1] as number;
  if ((flags & 0xe0) !== 0)
    throw new GzipError(`has flags 0x${flags.toString(16)} -- not supported`);
  const mtime =
    ((fixed[2] as number) |
      ((fixed[3] as number) << 8) |
      ((fixed[4] as number) << 16) |
      ((fixed[5] as number) << 24)) >>>
    0;
  if (flags & FLAG_EXTRA) {
    const size = need(source, 2);
    need(source, (size[0] as number) | ((size[1] as number) << 8));
  }
  const name = flags & FLAG_NAME ? zeroTerminated(source) : undefined;
  if (flags & FLAG_COMMENT) zeroTerminated(source);
  if (flags & FLAG_HCRC) need(source, 2);
  return { name, mtime };
}

export type Decompressed = {
  /** The first member's header (`-N` restores its name and time). */
  readonly header: MemberHeader;
  /** A warning to print and exit 2 with, as GNU gzip does for data after the last member. */
  readonly trailing: string | undefined;
};

/**
 * Decompresses every member of a gzip stream to `sink`, checking each one's CRC and length.
 * Throws `GzipError` with GNU gzip's wording; `"not in gzip format"` when the input does not start
 * with the gzip magic.
 */
export function gunzip(
  source: ByteSource,
  sink: (data: Uint8Array) => void,
): Decompressed {
  let first: MemberHeader | undefined;
  for (;;) {
    const magic = source.read(2);
    if (first !== undefined) {
      if (magic.length === 0) break;
      if (magic.length < 2 || magic[0] !== 0x1f || magic[1] !== 0x8b) {
        // GNU gzip ignores trailing zeros quietly and warns about anything else.
        let zeros = magic.every((byte) => byte === 0);
        for (
          let chunk = source.chunk();
          zeros && chunk.length > 0;
          chunk = source.chunk()
        )
          zeros = chunk.every((byte) => byte === 0);
        while (source.chunk().length > 0);
        return {
          header: first,
          trailing: zeros
            ? undefined
            : "decompression OK, trailing garbage ignored",
        };
      }
    } else if (magic.length < 2 || magic[0] !== 0x1f || magic[1] !== 0x8b)
      throw new GzipError("not in gzip format");
    const header = readHeader(source);
    first ??= header;
    let crc = 0;
    let size = 0;
    inflate(source, (data) => {
      crc = crc32(crc, data);
      size = (size + data.length) >>> 0;
      sink(data);
    });
    const trailer = need(source, 8);
    const view = new DataView(trailer.buffer, trailer.byteOffset, 8);
    if (view.getUint32(0, true) !== crc)
      throw new GzipError("invalid compressed data--crc error");
    if (view.getUint32(4, true) !== size)
      throw new GzipError("invalid compressed data--length error");
  }
  return { header: first, trailing: undefined };
}

// ---- compression ----

export type CompressOptions = {
  readonly level: number;
  readonly name?: string | undefined;
  readonly mtime?: number | undefined;
};

/** A gzip member written as data comes: `push` the input, `end` to finish; `sink` receives the output. */
export class GzipWriter {
  readonly #deflate: Deflate;
  #crc = 0;
  #size = 0;
  readonly #sink: (data: Uint8Array) => void;

  constructor(options: CompressOptions, sink: (data: Uint8Array) => void) {
    this.#sink = sink;
    const name =
      options.name === undefined
        ? undefined
        : Uint8Array.from(options.name, (char) => char.charCodeAt(0) & 0xff);
    const header = new Uint8Array(
      10 + (name === undefined ? 0 : name.length + 1),
    );
    header.set([0x1f, 0x8b, 8, name === undefined ? 0 : FLAG_NAME]);
    new DataView(header.buffer).setUint32(4, options.mtime ?? 0, true);
    // XFL: 2 for the slowest level, 4 for the fastest; OS 3 is Unix.
    header[8] = options.level === 9 ? 2 : options.level === 1 ? 4 : 0;
    header[9] = 3;
    if (name !== undefined) header.set(name, 10);
    sink(header);
    this.#deflate = new Deflate({ level: options.level as 1 }, (data) => {
      if (data.length > 0) this.#sink(data);
    });
  }

  push(data: Uint8Array): void {
    this.#crc = crc32(this.#crc, data);
    this.#size = (this.#size + data.length) >>> 0;
    this.#deflate.push(data, false);
  }

  end(): void {
    this.#deflate.push(new Uint8Array(0), true);
    const trailer = new Uint8Array(8);
    const view = new DataView(trailer.buffer);
    view.setUint32(0, this.#crc, true);
    view.setUint32(4, this.#size, true);
    this.#sink(trailer);
  }
}
