// TurboSHAKE128/256 and KangarooTwelve (KT128, KT256) as src/crypto/crypto_turboshake.cc computes them
// for WebCrypto's digest(): Node implements Keccak-p[1600, 12] itself rather than through OpenSSL, and
// so does this file, with each 64-bit lane held as two 32-bit halves.

/** The round constants of rounds 12 to 23 (Keccak-p[1600, 12]), low and high halves. */
const IOTAS = [
  0x000000008000808bn,
  0x800000000000008bn,
  0x8000000000008089n,
  0x8000000000008003n,
  0x8000000000008002n,
  0x8000000000000080n,
  0x000000000000800an,
  0x800000008000000an,
  0x8000000080008081n,
  0x8000000000008080n,
  0x0000000080000001n,
  0x8000000080008008n
].flatMap((constant) => [Number(constant & 0xffffffffn), Number(constant >> 32n)]);
/** The rho rotation of lane x + 5y. */
const RHO = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
/** Where pi moves lane x + 5y: to y + 5((2x + 3y) mod 5). */
const PI = Array.from({ length: 25 }, (_, lane) => {
  const x = lane % 5;
  const y = Math.floor(lane / 5);
  return y + 5 * ((2 * x + 3 * y) % 5);
});

/** KeccakP1600_12 on 25 lanes, lane i at state[2i] (low) and state[2i + 1] (high). */
function keccakP1600x12(state: Uint32Array, scratch: Uint32Array): void {
  const c = scratch.subarray(0, 10);
  const b = scratch.subarray(10, 60);
  for (let round = 0; round < 12; round += 1) {
    // theta
    for (let x = 0; x < 5; x += 1) {
      c[2 * x] =
        (state[2 * x] ?? 0) ^
        (state[2 * x + 10] ?? 0) ^
        (state[2 * x + 20] ?? 0) ^
        (state[2 * x + 30] ?? 0) ^
        (state[2 * x + 40] ?? 0);
      c[2 * x + 1] =
        (state[2 * x + 1] ?? 0) ^
        (state[2 * x + 11] ?? 0) ^
        (state[2 * x + 21] ?? 0) ^
        (state[2 * x + 31] ?? 0) ^
        (state[2 * x + 41] ?? 0);
    }
    for (let x = 0; x < 5; x += 1) {
      const before = 2 * ((x + 4) % 5);
      const after = 2 * ((x + 1) % 5);
      const lo = c[after] ?? 0;
      const hi = c[after + 1] ?? 0;
      const dLo = (c[before] ?? 0) ^ ((lo << 1) | (hi >>> 31));
      const dHi = (c[before + 1] ?? 0) ^ ((hi << 1) | (lo >>> 31));
      for (let y = 0; y < 25; y += 5) {
        state[2 * (x + y)] = (state[2 * (x + y)] ?? 0) ^ dLo;
        state[2 * (x + y) + 1] = (state[2 * (x + y) + 1] ?? 0) ^ dHi;
      }
    }
    // rho and pi
    for (let lane = 0; lane < 25; lane += 1) {
      let lo = state[2 * lane] ?? 0;
      let hi = state[2 * lane + 1] ?? 0;
      let shift = RHO[lane] ?? 0;
      if (shift >= 32) {
        [lo, hi] = [hi, lo];
        shift -= 32;
      }
      if (shift !== 0) [lo, hi] = [(lo << shift) | (hi >>> (32 - shift)), (hi << shift) | (lo >>> (32 - shift))];
      const to = PI[lane] ?? 0;
      b[2 * to] = lo;
      b[2 * to + 1] = hi;
    }
    // chi
    for (let y = 0; y < 25; y += 5) {
      for (let x = 0; x < 5; x += 1) {
        const at = 2 * (x + y);
        const one = 2 * (((x + 1) % 5) + y);
        const two = 2 * (((x + 2) % 5) + y);
        state[at] = (b[at] ?? 0) ^ (~(b[one] ?? 0) & (b[two] ?? 0));
        state[at + 1] = (b[at + 1] ?? 0) ^ (~(b[one + 1] ?? 0) & (b[two + 1] ?? 0));
      }
    }
    // iota
    state[0] = (state[0] ?? 0) ^ (IOTAS[2 * round] ?? 0);
    state[1] = (state[1] ?? 0) ^ (IOTAS[2 * round + 1] ?? 0);
  }
}

/** XORs `rate` bytes of `block` (little-endian lanes) into the state. */
function absorb(state: Uint32Array, block: Uint8Array, rate: number): void {
  const view = new DataView(block.buffer, block.byteOffset, rate);
  for (let i = 0; i < rate / 4; i += 1) state[i] = (state[i] ?? 0) ^ view.getUint32(4 * i, true);
}

/** TurboSHAKE(input, rate, domain separation byte) squeezed to `length` bytes. */
function turboShake(input: Uint8Array, rate: number, domain: number, length: number): Uint8Array {
  const state = new Uint32Array(50);
  const scratch = new Uint32Array(60);
  let offset = 0;
  for (; offset + rate <= input.byteLength; offset += rate) {
    absorb(state, input.subarray(offset, offset + rate), rate);
    keccakP1600x12(state, scratch);
  }
  const pad = new Uint8Array(rate);
  pad.set(input.subarray(offset));
  pad[input.byteLength - offset] = (pad[input.byteLength - offset] ?? 0) ^ domain;
  pad[rate - 1] = (pad[rate - 1] ?? 0) ^ 0x80;
  absorb(state, pad, rate);
  keccakP1600x12(state, scratch);
  const out = new Uint8Array(length);
  const block = new Uint8Array(rate);
  const view = new DataView(block.buffer);
  for (let at = 0; at < length;) {
    for (let i = 0; i < rate / 4; i += 1) view.setUint32(4 * i, state[i] ?? 0, true);
    const take = Math.min(rate, length - at);
    out.set(block.subarray(0, take), at);
    at += take;
    if (at < length) keccakP1600x12(state, scratch);
  }
  return out;
}

const RATE = { 128: 168, 256: 136 } as const;
const CHUNK = 8192;

/** TurboSHAKE128 or TurboSHAKE256 of `input`. */
export function turboShakeDigest(bits: 128 | 256, input: Uint8Array, domain: number, length: number): Uint8Array {
  return turboShake(input, RATE[bits], domain, length);
}

/** LengthEncode: big-endian bytes without leading zeros, then their count. */
function lengthEncode(value: number): Uint8Array {
  const bytes: number[] = [];
  for (let rest = value; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  return Uint8Array.from([...bytes, bytes.length]);
}

/** KT128 (TurboSHAKE128, 32-byte chaining values) or KT256 (TurboSHAKE256, 64-byte) of `message`. */
export function kangarooTwelve(
  bits: 128 | 256,
  message: Uint8Array,
  customization: Uint8Array,
  length: number
): Uint8Array {
  const rate = RATE[bits];
  const cvLength = bits === 128 ? 32 : 64;
  const encoded = lengthEncode(customization.byteLength);
  const s = new Uint8Array(message.byteLength + customization.byteLength + encoded.byteLength);
  s.set(message);
  s.set(customization, message.byteLength);
  s.set(encoded, message.byteLength + customization.byteLength);
  if (s.byteLength <= CHUNK) return turboShake(s, rate, 0x07, length);
  const blocks = Math.ceil((s.byteLength - CHUNK) / CHUNK);
  const blockCount = lengthEncode(blocks);
  const node = new Uint8Array(CHUNK + 8 + blocks * cvLength + blockCount.byteLength + 2);
  node.set(s.subarray(0, CHUNK));
  node[CHUNK] = 0x03;
  let at = CHUNK + 8;
  for (let offset = CHUNK; offset < s.byteLength; offset += CHUNK) {
    node.set(turboShake(s.subarray(offset, Math.min(offset + CHUNK, s.byteLength)), rate, 0x0b, cvLength), at);
    at += cvLength;
  }
  node.set(blockCount, at);
  node[at + blockCount.byteLength] = 0xff;
  node[at + blockCount.byteLength + 1] = 0xff;
  return turboShake(node, rate, 0x06, length);
}
