/**
 * MD5 (RFC 1321), SHA-1 and SHA-256 (FIPS 180-4), written from the specifications. They run in
 * every runner, unlike the Node layer's native module, which only some hosts hand to runners.
 */
export type Digest = {
  update(bytes: Uint8Array): void;
  /** The digest of everything given; the object is spent afterwards. */
  finish(): Uint8Array;
};

export type Algorithm = {
  /** The name `--tag` prints, such as `SHA256`. */
  readonly tag: string;
  /** Digest length in bytes. */
  readonly size: number;
  readonly create: () => Digest;
};

const BLOCK = 64;

/** The Merkle–Damgård frame all three share: 64-byte blocks, a 0x80 pad and a 64-bit bit length. */
abstract class BlockDigest implements Digest {
  readonly #block = new Uint8Array(BLOCK);
  #used = 0;
  #length = 0;
  protected readonly words = new Uint32Array(BLOCK / 4);
  protected abstract readonly bigEndian: boolean;

  protected abstract compress(): void;
  protected abstract state(): Uint32Array;

  update(bytes: Uint8Array): void {
    this.#length += bytes.byteLength;
    let at = 0;
    while (at < bytes.byteLength) {
      const take = Math.min(BLOCK - this.#used, bytes.byteLength - at);
      this.#block.set(bytes.subarray(at, at + take), this.#used);
      this.#used += take;
      at += take;
      if (this.#used === BLOCK) this.#consume();
    }
  }

  finish(): Uint8Array {
    const bits = this.#length * 8;
    this.#block[this.#used++] = 0x80;
    if (this.#used > BLOCK - 8) {
      this.#block.fill(0, this.#used);
      this.#consume();
    }
    this.#block.fill(0, this.#used);
    const view = new DataView(this.#block.buffer);
    const high = Math.floor(bits / 2 ** 32);
    const low = bits >>> 0;
    if (this.bigEndian) {
      view.setUint32(56, high);
      view.setUint32(60, low);
    } else {
      view.setUint32(56, low, true);
      view.setUint32(60, high, true);
    }
    this.#consume();
    const state = this.state();
    const out = new Uint8Array(state.length * 4);
    const outView = new DataView(out.buffer);
    state.forEach((word, index) => outView.setUint32(index * 4, word, !this.bigEndian));
    return out;
  }

  #consume(): void {
    const view = new DataView(this.#block.buffer);
    for (let index = 0; index < 16; index += 1) this.words[index] = view.getUint32(index * 4, !this.bigEndian);
    this.compress();
    this.#used = 0;
  }
}

function rotl(value: number, count: number): number {
  return (value << count) | (value >>> (32 - count));
}

const MD5_SHIFTS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const MD5_K = Uint32Array.from({ length: 64 }, (_, index) => Math.floor(Math.abs(Math.sin(index + 1)) * 2 ** 32));

class Md5 extends BlockDigest {
  protected readonly bigEndian = false;
  readonly #h = Uint32Array.of(0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476);

  protected compress(): void {
    const w = this.words;
    const h = this.#h;
    let [a, b, c, d] = h as unknown as [number, number, number, number];
    for (let i = 0; i < 64; i += 1) {
      const round = i >> 4;
      let f: number;
      let g: number;
      if (round === 0) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (round === 1) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) & 15;
      } else if (round === 2) {
        f = b ^ c ^ d;
        g = (3 * i + 5) & 15;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) & 15;
      }
      const sum = (a + f + (MD5_K[i] as number) + (w[g] as number)) | 0;
      a = d;
      d = c;
      c = b;
      b = (b + rotl(sum, MD5_SHIFTS[(round << 2) | (i & 3)] as number)) | 0;
    }
    h[0] = (h[0] as number) + a;
    h[1] = (h[1] as number) + b;
    h[2] = (h[2] as number) + c;
    h[3] = (h[3] as number) + d;
  }

  protected state(): Uint32Array {
    return this.#h;
  }
}

class Sha1 extends BlockDigest {
  protected readonly bigEndian = true;
  readonly #h = Uint32Array.of(0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0);
  readonly #w = new Uint32Array(80);

  protected compress(): void {
    const w = this.#w;
    w.set(this.words);
    for (let t = 16; t < 80; t += 1)
      w[t] = rotl((w[t - 3] as number) ^ (w[t - 8] as number) ^ (w[t - 14] as number) ^ (w[t - 16] as number), 1);
    const h = this.#h;
    let [a, b, c, d, e] = h as unknown as [number, number, number, number, number];
    for (let t = 0; t < 80; t += 1) {
      let f: number;
      let k: number;
      if (t < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (t < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (t < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = (rotl(a, 5) + f + e + k + (w[t] as number)) | 0;
      e = d;
      d = c;
      c = rotl(b, 30);
      b = a;
      a = temp;
    }
    h[0] = (h[0] as number) + a;
    h[1] = (h[1] as number) + b;
    h[2] = (h[2] as number) + c;
    h[3] = (h[3] as number) + d;
    h[4] = (h[4] as number) + e;
  }

  protected state(): Uint32Array {
    return this.#h;
  }
}

/** The first 32 bits of the fractional parts of the cube roots of the first 64 primes. */
const SHA256_K = Uint32Array.of(
  0x428a2f98,
  0x71374491,
  0xb5c0fbcf,
  0xe9b5dba5,
  0x3956c25b,
  0x59f111f1,
  0x923f82a4,
  0xab1c5ed5,
  0xd807aa98,
  0x12835b01,
  0x243185be,
  0x550c7dc3,
  0x72be5d74,
  0x80deb1fe,
  0x9bdc06a7,
  0xc19bf174,
  0xe49b69c1,
  0xefbe4786,
  0x0fc19dc6,
  0x240ca1cc,
  0x2de92c6f,
  0x4a7484aa,
  0x5cb0a9dc,
  0x76f988da,
  0x983e5152,
  0xa831c66d,
  0xb00327c8,
  0xbf597fc7,
  0xc6e00bf3,
  0xd5a79147,
  0x06ca6351,
  0x14292967,
  0x27b70a85,
  0x2e1b2138,
  0x4d2c6dfc,
  0x53380d13,
  0x650a7354,
  0x766a0abb,
  0x81c2c92e,
  0x92722c85,
  0xa2bfe8a1,
  0xa81a664b,
  0xc24b8b70,
  0xc76c51a3,
  0xd192e819,
  0xd6990624,
  0xf40e3585,
  0x106aa070,
  0x19a4c116,
  0x1e376c08,
  0x2748774c,
  0x34b0bcb5,
  0x391c0cb3,
  0x4ed8aa4a,
  0x5b9cca4f,
  0x682e6ff3,
  0x748f82ee,
  0x78a5636f,
  0x84c87814,
  0x8cc70208,
  0x90befffa,
  0xa4506ceb,
  0xbef9a3f7,
  0xc67178f2
);

function rotr(value: number, count: number): number {
  return (value >>> count) | (value << (32 - count));
}

class Sha256 extends BlockDigest {
  protected readonly bigEndian = true;
  readonly #h = Uint32Array.of(
    0x6a09e667,
    0xbb67ae85,
    0x3c6ef372,
    0xa54ff53a,
    0x510e527f,
    0x9b05688c,
    0x1f83d9ab,
    0x5be0cd19
  );
  readonly #w = new Uint32Array(64);

  protected compress(): void {
    const w = this.#w;
    w.set(this.words);
    for (let t = 16; t < 64; t += 1) {
      const x = w[t - 15] as number;
      const y = w[t - 2] as number;
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
      w[t] = (w[t - 16] as number) + s0 + (w[t - 7] as number) + s1;
    }
    const h = this.#h;
    let [a, b, c, d, e, f, g, hh] = h as unknown as [number, number, number, number, number, number, number, number];
    for (let t = 0; t < 64; t += 1) {
      const t1 =
        (hh +
          (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) +
          ((e & f) ^ (~e & g)) +
          (SHA256_K[t] as number) +
          (w[t] as number)) |
        0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    [a, b, c, d, e, f, g, hh].forEach((value, index) => {
      h[index] = (h[index] as number) + value;
    });
  }

  protected state(): Uint32Array {
    return this.#h;
  }
}

export const MD5: Algorithm = { tag: "MD5", size: 16, create: () => new Md5() };
export const SHA1: Algorithm = { tag: "SHA1", size: 20, create: () => new Sha1() };
export const SHA256: Algorithm = { tag: "SHA256", size: 32, create: () => new Sha256() };

export function hex(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += byte.toString(16).padStart(2, "0");
  return text;
}
