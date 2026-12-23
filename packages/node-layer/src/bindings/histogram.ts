// internalBinding('performance').Histogram and SlidingWindowHistogram: src/histogram.cc and histogram-inl.h
// over deps/histogram's hdr_histogram.c, as Node v26.15.1 is built for darwin-arm64 (and, for the
// contraction below, for x86-64 Linux).
// Values live in the int64 domain as bigint; bucket and index arithmetic is int32 as number.
// Floating point follows that build: clang contracts `a * b + c` within one C/C++ expression into a
// fused multiply-add (fma below, wherever the C++ contracts), and darwin's libm exp/log/log1p/log2 round
// (nearly always) correctly, which V8's Math functions do not. Darwin's lgamma and erfc are its own;
// msun's lgamma and a correctly rounded erfc stand in for them and agree with most, not all, of its results.
import { codedError } from "./errors.ts";

const INT64_MAX = (1n << 63n) - 1n;
const UINT64_MAX = (1n << 64n) - 1n;
const toInt64 = (value: bigint): bigint => BigInt.asIntN(64, value);

function clz64(value: bigint): number {
  const high = Number(value >> 32n);
  return high !== 0 ? Math.clz32(high) : 32 + Math.clz32(Number(value & 0xffffffffn));
}

/** static_cast<int64_t>(double) as arm64's fcvtzs performs it: truncation, NaN to 0, saturating at the int64 range. */
function castInt64(value: number): bigint {
  if (Number.isNaN(value)) return 0n;
  if (value >= 2 ** 63) return INT64_MAX;
  if (value <= -(2 ** 63)) return -INT64_MAX - 1n;
  return BigInt(Math.trunc(value));
}

/** A CHECK in histogram.cc: Node aborts; here the call throws. */
function check(condition: boolean, what: string): asserts condition {
  if (!condition) throw new Error(`histogram binding: CHECK(${what}) failed`);
}

const isNumberOrBigInt = (value: unknown): value is number | bigint =>
  typeof value === "number" || typeof value === "bigint";
/** v8::Value::IsUint32. */
const isUint32 = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff && !Object.is(value, -0);

/** BigInt::Int64Value(&lossless). */
const int64Value = (value: bigint): { value: bigint; lossless: boolean } => {
  const int64 = toInt64(value);
  return { value: int64, lossless: int64 === value };
};

/** args[i] as the Record/RecordCorrected callbacks read it: a BigInt's Int64Value, or a Number cast to int64. */
const recordedInt64 = (value: number | bigint): { value: bigint; lossless: boolean } =>
  typeof value === "bigint" ? int64Value(value) : { value: castInt64(value), lossless: true };

// Brand checks that hold for objects of any realm, as v8::Value::IsMap and IsXxxArray do.
const mapSize = Object.getOwnPropertyDescriptor(Map.prototype, "size")!.get!;
const mapSet = Map.prototype.set;
const typedArrayName = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Int8Array.prototype) as object,
  Symbol.toStringTag
)!.get!;
const typedArrayLength = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Int8Array.prototype) as object,
  "length"
)!.get!;
function isMap(value: unknown): value is Map<unknown, unknown> {
  try {
    Reflect.apply(mapSize, value, []);
    return true;
  } catch {
    return false;
  }
}
const isTypedArray = (value: unknown, name: string): boolean => Reflect.apply(typedArrayName, value, []) === name;
/** v8::Map::Set: the map's own entries, never a `set` the guest put on it. */
const setEntry = (map: Map<unknown, unknown>, key: unknown, value: unknown): void =>
  void Reflect.apply(mapSet, map, [key, value]);
/** A Float64Array's elements, as the binding reads them from its backing store. */
function float64Elements(input: unknown): number[] {
  const view = input as Float64Array;
  const length = Reflect.apply(typedArrayLength, view, []) as number;
  const values: number[] = [];
  for (let i = 0; i < length; i++) values.push(view[i]!);
  return values;
}

// ---------------------------------------------------------------------------------------------
// darwin libm and clang's contraction
// ---------------------------------------------------------------------------------------------

/** Bits of one double, for the word tests hdr and libm make. */
const f64Scratch = new Float64Array(1);
const u32Scratch = new Uint32Array(f64Scratch.buffer);

/** One ulp from `v` toward the sign of `direction`; `v` is finite and non-zero. */
function stepToward(v: number, direction: number): number {
  f64Scratch[0] = v;
  const away = direction > 0 === v > 0;
  let low = u32Scratch[0]!;
  let high = u32Scratch[1]!;
  if (away) {
    low = (low + 1) >>> 0;
    if (low === 0) high = (high + 1) >>> 0;
  } else {
    if (low === 0) high = (high - 1) >>> 0;
    low = (low - 1) >>> 0;
  }
  u32Scratch[0] = low;
  u32Scratch[1] = high;
  return f64Scratch[0]!;
}

const SPLITTER = 134217729; // 2^27 + 1
/** The rounding error of a * b, exact while neither factor nor the product leaves the normal range (Dekker). */
function productError(a: number, b: number, p: number): number {
  let t = SPLITTER * a;
  const ah = t - (t - a);
  const al = a - ah;
  t = SPLITTER * b;
  const bh = t - (t - b);
  const bl = b - bh;
  return ah * bh - p + ah * bl + al * bh + al * bl;
}

/**
 * fma(a, b, c) rounded once, which clang emits for `a * b + c` in one C/C++ expression
 * (-ffp-contract=on is its default on darwin-arm64, where the fmadd instruction exists).
 * Boldo and Melquiond's emulation: the exact product, an exact sum with c, and the low parts
 * added with rounding to odd so the last rounding is the only one.
 */
function fusedMultiplyAdd(a: number, b: number, c: number): number {
  const p = a * b;
  const ap = Math.abs(p);
  if (!(ap < 2 ** 1000 && ap > 2 ** -900) || !Number.isFinite(c) || Math.abs(a) > 2 ** 995 || Math.abs(b) > 2 ** 995)
    return p + c;
  const e = productError(a, b, p);
  const th = c + p;
  const tb = th - c;
  const tl = c - (th - tb) + (p - tb);
  let v = tl + e;
  const vb = v - tl;
  const w = tl - (v - vb) + (e - vb);
  if (w !== 0) {
    f64Scratch[0] = v;
    if ((u32Scratch[0]! & 1) === 0) v = stepToward(v, w);
  }
  return th + v;
}

/**
 * Whether the Node this layer stands in for contracts `a * b + c`: its arm64 builds do (clang's and
 * gcc's default where fmadd exists); its x86-64 builds, for the baseline ISA without FMA, round the
 * product and the sum apart. Under a host Node the layer follows that host; in a browser, which has
 * none, it follows the x86-64 Linux build.
 */
const CONTRACTS = (() => {
  const host = (globalThis as { process?: { release?: { name?: unknown }; arch?: unknown } }).process;
  return host?.release?.name === "node" && host.arch === "arm64";
})();
/** `a * b + c` as the C++ evaluates it: one fma where it contracts, else two roundings. */
const fma: (a: number, b: number, c: number) => number = CONTRACTS ? fusedMultiplyAdd : (a, b, c) => a * b + c;

// Double-double arithmetic for libm's functions: [hi, lo] with |lo| <= ulp(hi) / 2.
type DD = readonly [number, number];
function twoSum(a: number, b: number): DD {
  const s = a + b;
  const bb = s - a;
  return [s, a - (s - bb) + (b - bb)];
}
function fastTwoSum(a: number, b: number): DD {
  const s = a + b;
  return [s, b - (s - a)];
}
function ddAdd(a: DD, b: DD): DD {
  const [s, e0] = twoSum(a[0], b[0]);
  const [t, f] = twoSum(a[1], b[1]);
  const [s1, e1] = fastTwoSum(s, e0 + t);
  return fastTwoSum(s1, e1 + f);
}
function ddMul(a: DD, b: DD): DD {
  const p = a[0] * b[0];
  return fastTwoSum(p, productError(a[0], b[0], p) + (a[0] * b[1] + a[1] * b[0]));
}
function ddMulNumber(a: DD, b: number): DD {
  const p = a[0] * b;
  return fastTwoSum(p, productError(a[0], b, p) + a[1] * b);
}
function ddDiv(a: DD, b: DD): DD {
  const q1 = a[0] / b[0];
  let r = ddAdd(a, ddMulNumber(b, -q1));
  const q2 = r[0] / b[0];
  r = ddAdd(r, ddMulNumber(b, -q2));
  const q3 = r[0] / b[0];
  return ddAdd(fastTwoSum(q1, q2), [q3, 0]);
}
const ddNeg = (a: DD): DD => [-a[0], -a[1]];
const ddRound = (a: DD): number => a[0] + a[1];

const DD_LN2: DD = [6.931471805599452862e-1, 2.319046813846299558e-17];
const LN2_TAIL = 5.707708438416212066e-34;
const DD_PI: DD = [3.141592653589793116, 1.224646799147353207e-16];
const INVERSE_FACTORIALS: DD[] = [];
{
  let factorial: DD = [1, 0];
  for (let i = 1; i <= 14; i++) {
    factorial = ddMulNumber(factorial, i);
    INVERSE_FACTORIALS.push(ddDiv([1, 0], factorial));
  }
}

/** e^a for a double-double a, to about 2^-100 relative. */
function ddExp(a: DD): DD {
  if (a[0] > 709.8) return [Number.POSITIVE_INFINITY, 0];
  if (a[0] < -745.2) return [0, 0];
  const k = Math.round(a[0] / DD_LN2[0]);
  let r = ddAdd(ddAdd(a, ddMulNumber(DD_LN2, -k)), [-k * LN2_TAIL, 0]);
  r = [r[0] / 512, r[1] / 512];
  // e^r - 1 by Taylor, then (e^r - 1) doubled nine times as e^2r - 1 = (e^r - 1)(e^r + 1).
  let sum: DD = [0, 0];
  let power: DD = [1, 0];
  for (const inverse of INVERSE_FACTORIALS) {
    power = ddMul(power, r);
    sum = ddAdd(sum, ddMul(power, inverse));
  }
  for (let i = 0; i < 9; i++) sum = ddMul(sum, ddAdd(sum, [2, 0]));
  let result = ddAdd(sum, [1, 0]);
  let scale = k;
  while (scale > 1000) {
    result = [result[0] * 2 ** 1000, result[1] * 2 ** 1000];
    scale -= 1000;
  }
  while (scale < -1000) {
    result = [result[0] * 2 ** -1000, result[1] * 2 ** -1000];
    scale += 1000;
  }
  return [result[0] * 2 ** scale, result[1] * 2 ** scale];
}

/** log(a) for a positive finite double-double a: one Newton step y + a e^-y - 1 from `start`. */
function ddLog(a: DD, start = Math.log(a[0])): DD {
  const y: DD = [start, 0];
  return ddAdd(y, ddAdd(ddMul(a, ddExp(ddNeg(y))), [-1, 0]));
}

/** libm exp, log, log1p, log2: rounded once from double-double results, as darwin's libm rounds (nearly always) correctly. */
function cExp(x: number): number {
  if (Number.isNaN(x)) return x;
  if (x > 709.782712893384) return Number.POSITIVE_INFINITY;
  if (x < -745.1332191019412) return 0;
  return ddRound(ddExp([x, 0]));
}
function cLog(x: number): number {
  if (!(x > 0) || x === Number.POSITIVE_INFINITY) return Math.log(x);
  return ddRound(ddLog([x, 0]));
}
function cLog1p(x: number): number {
  if (!(x > -1) || x === Number.POSITIVE_INFINITY || x === 0) return Math.log1p(x);
  return ddRound(ddLog(twoSum(1, x), Math.log1p(x)));
}
function cLog2(x: number): number {
  if (!(x > 0) || x === Number.POSITIVE_INFINITY) return Math.log2(x);
  return ddRound(ddDiv(ddLog([x, 0]), DD_LN2));
}

// FreeBSD msun's lgamma for positive arguments (e_lgamma_r.c), its polynomials and products contracted
// into fmas as clang compiles C; darwin's lgamma agrees with it to the last bit for nearly every x below
// 0.23 or from 8 on, which covers the large beta shapes the statistics pass, and for about two thirds in between.
const LGAMMA_A = [
  7.72156649015328655494e-2, 3.22467033424113591611e-1, 6.73523010531292681824e-2, 2.05808084325167332806e-2,
  7.38555086081402883957e-3, 2.89051383673415629091e-3, 1.19270763183362067845e-3, 5.10069792153511336608e-4,
  2.20862790713908385557e-4, 1.08011567247583939954e-4, 2.52144565451257326939e-5, 4.4864094961891516015e-5
];
const LGAMMA_T = [
  4.83836122723810047042e-1, -1.47587722994593911752e-1, 6.46249402391333854778e-2, -3.27885410759859649565e-2,
  1.79706750811820387126e-2, -1.0314224129834143745e-2, 6.10053870246291332635e-3, -3.6845201678113825676e-3,
  2.2596478090061247225e-3, -1.40346469989232843813e-3, 8.81081882437654011382e-4, -5.38595305356740546715e-4,
  3.15632070903625950361e-4, -3.12754168375120860518e-4, 3.35529192635519073543e-4
];
const LGAMMA_U = [
  -7.72156649015328655494e-2, 6.32827064025093366517e-1, 1.45492250137234768737, 9.77717527963372745603e-1,
  2.28963728064692451092e-1, 1.33810918536787660377e-2
];
const LGAMMA_V = [
  0, 2.45597793713041134822, 2.12848976379893395361, 7.69285150456672783825e-1, 1.04222645593369134254e-1,
  3.2170924228242391181e-3
];
const LGAMMA_S = [
  -7.72156649015328655494e-2, 2.14982415960608852501e-1, 3.25778796408930981787e-1, 1.46350472652464452805e-1,
  2.6642270303363860956e-2, 1.84028451407337715652e-3, 3.19475326584100867617e-5
];
const LGAMMA_R = [
  0, 1.39200533467621045958, 7.21935547567138069525e-1, 1.71933865632803078993e-1, 1.86459191715652901344e-2,
  7.77942496381893596434e-4, 7.32668430744625636189e-6
];
const LGAMMA_W = [
  4.18938533204672725052e-1, 8.33333333333329678849e-2, -2.7777777772877553647e-3, 7.935065586430195585e-4,
  -5.95187557450339963135e-4, 8.36339918996282139126e-4, -1.63092934096575273989e-3
];
const LGAMMA_TC = 1.46163214496836224576;
const LGAMMA_TF = -1.21486290535849611461e-1;
const LGAMMA_TT = -3.63867699703950536541e-18;

/** c[from] + v (c[from + step] + v (...)) over `count` coefficients, each step an fma. */
function hornerFma(v: number, c: readonly number[], from: number, step: number, count: number): number {
  let acc = c[from + step * (count - 1)]!;
  for (let k = count - 2; k >= 0; k--) acc = fma(v, acc, c[from + step * k]!);
  return acc;
}

/** libm lgamma (__ieee754_lgamma_r). The statistics only pass positive arguments. */
function cLgamma(x: number): number {
  f64Scratch[0] = x;
  const ix = u32Scratch[1]! & 0x7fffffff;
  if (ix >= 0x7ff00000) return x * x;
  if (ix < (0x3ff - 70) << 20) return -cLog(Math.abs(x));
  // Negative arguments (sin_pi's reflection) never arise here; this is the same identity without msun's kernels.
  if (x < 0) return cLog(Math.PI / Math.abs(Math.sin(Math.PI * x) * x)) - cLgamma(-x);
  if ((ix === 0x3ff00000 || ix === 0x40000000) && u32Scratch[0] === 0) return 0;
  if (ix < 0x40000000) {
    let r: number;
    let y: number;
    let i: number;
    if (ix <= 0x3feccccc) {
      r = -cLog(x);
      if (ix >= 0x3fe76944) [y, i] = [1.0 - x, 0];
      else if (ix >= 0x3fcda661) [y, i] = [x - (LGAMMA_TC - 1.0), 1];
      else [y, i] = [x, 2];
    } else {
      r = 0.0;
      if (ix >= 0x3ffbb4c3) [y, i] = [2.0 - x, 0];
      else if (ix >= 0x3ff3b4c4) [y, i] = [x - LGAMMA_TC, 1];
      else [y, i] = [x - 1.0, 2];
    }
    if (i === 0) {
      const z = y * y;
      const p = fma(y, hornerFma(z, LGAMMA_A, 0, 2, 6), z * hornerFma(z, LGAMMA_A, 1, 2, 6));
      return r + fma(-0.5, y, p);
    }
    if (i === 1) {
      const z = y * y;
      const w = z * y;
      const p1 = hornerFma(w, LGAMMA_T, 0, 3, 5);
      const p2 = hornerFma(w, LGAMMA_T, 1, 3, 5);
      const p3 = hornerFma(w, LGAMMA_T, 2, 3, 5);
      return r + (LGAMMA_TF + fma(z, p1, -fma(-w, fma(y, p3, p2), LGAMMA_TT)));
    }
    const p1 = y * hornerFma(y, LGAMMA_U, 0, 1, 6);
    const p2 = fma(y, hornerFma(y, LGAMMA_V, 1, 1, 5), 1.0);
    return r + fma(-0.5, y, p1 / p2);
  }
  if (ix < 0x40200000) {
    // lgamma(x) = lgamma(y + 2) + log((y + 2)(y + 3)...)
    const i = Math.trunc(x);
    const y = x - i;
    const p = y * hornerFma(y, LGAMMA_S, 0, 1, 7);
    const q = fma(y, hornerFma(y, LGAMMA_R, 1, 1, 6), 1.0);
    let r = fma(0.5, y, p / q);
    let z = 1.0;
    for (let k = i - 1; k >= 2; k--) z *= y + k;
    if (i >= 3) r += cLog(z);
    return r;
  }
  if (ix < 0x43900000) {
    const t = cLog(x);
    const z = 1.0 / x;
    const w = fma(z, hornerFma(z * z, LGAMMA_W, 1, 1, 6), LGAMMA_W[0]!);
    return fma(x - 0.5, t - 1.0, w);
  }
  return x * (cLog(x) - 1.0);
}

const DD_TWO_OVER_SQRT_PI: DD = (() => {
  // sqrt(pi) by one Newton step s + (pi - s^2) / 2s from the double root.
  const s = Math.sqrt(DD_PI[0]);
  const root = ddAdd([s, 0], ddDiv(ddAdd(DD_PI, ddNeg(ddMul([s, 0], [s, 0]))), [2 * s, 0]));
  return ddDiv([2, 0], root);
})();

/** erfc(x) as a double-double, x >= 0 finite. */
function ddErfc(x: number): DD {
  const x2 = ((): DD => {
    const p = x * x;
    return [p, productError(x, x, p)];
  })();
  if (x < 4.5) {
    let erf: DD;
    if (x < 0.5) {
      // erf(x) = 2/sqrt(pi) sum (-1)^n x^(2n+1) / (n! (2n+1))
      let term: DD = [x, 0];
      let sum: DD = [x, 0];
      for (let n = 1; n < 40; n++) {
        term = ddDiv(ddMul(term, ddNeg(x2)), [n, 0]);
        const add = ddDiv(term, [2 * n + 1, 0]);
        sum = ddAdd(sum, add);
        if (Math.abs(add[0]) < 1e-36 * Math.abs(sum[0])) break;
      }
      erf = ddMul(sum, DD_TWO_OVER_SQRT_PI);
    } else {
      // erf(x) = 2/sqrt(pi) e^-x^2 sum 2^n x^(2n+1) / (2n+1)!!
      let term: DD = [x, 0];
      let sum: DD = [x, 0];
      for (let n = 1; n < 400; n++) {
        term = ddDiv(ddMulNumber(ddMul(term, x2), 2), [2 * n + 1, 0]);
        sum = ddAdd(sum, term);
        if (term[0] < 1e-36 * sum[0]) break;
      }
      erf = ddMul(ddMul(sum, DD_TWO_OVER_SQRT_PI), ddExp(ddNeg(x2)));
    }
    return ddAdd([1, 0], ddNeg(erf));
  }
  // erfc(x) = e^-x^2 / sqrt(pi) / (x + (1/2) / (x + 1 / (x + (3/2) / (x + ...)))), evaluated from the tail.
  let tail: DD = [x, 0];
  for (let n = 600; n >= 1; n--) tail = ddAdd([x, 0], ddDiv([n / 2, 0], tail));
  const front = ddMul(ddExp(ddNeg(x2)), [DD_TWO_OVER_SQRT_PI[0] / 2, DD_TWO_OVER_SQRT_PI[1] / 2]);
  return ddDiv(front, tail);
}

/** libm erfc. */
function cErfc(x: number): number {
  if (Number.isNaN(x)) return x;
  if (x === Number.POSITIVE_INFINITY) return 0;
  if (x === Number.NEGATIVE_INFINITY) return 2;
  if (x < 0) return ddRound(ddAdd([2, 0], ddNeg(ddErfc(-x))));
  if (x > 27.3) return 0;
  return ddRound(ddErfc(x));
}

// ---------------------------------------------------------------------------------------------
// deps/histogram/src/hdr_histogram.c
// ---------------------------------------------------------------------------------------------

/**
 * What move_next derives from each counts index: hdr_value_at_index and the lowest, highest and median
 * equivalent values and range size from that value's bucket. It depends on the layout alone, so
 * histograms of one layout share it, built on first use.
 */
type IndexTable = {
  readonly value: bigint[];
  readonly lowest: bigint[];
  readonly highest: bigint[];
  readonly median: bigint[];
};
const indexTables = new Map<string, IndexTable>();

/** struct hdr_histogram with the operations Node's Histogram calls. */
class HdrHistogram {
  readonly lowestDiscernibleValue: bigint;
  readonly highestTrackableValue: bigint;
  readonly unitMagnitude: number;
  readonly significantFigures: number;
  readonly subBucketHalfCountMagnitude: number;
  readonly subBucketHalfCount: number;
  readonly subBucketMask: bigint;
  readonly subBucketCount: number;
  readonly countsLen: number;
  readonly counts: BigInt64Array;
  totalCount = 0n;
  minValue = INT64_MAX;
  maxValue = 0n;
  normalizingIndexOffset = 0;
  conversionRatio = 1.0;
  #table: IndexTable | null = null;

  /** hdr_init: hdr_calculate_bucket_config, null where it returns EINVAL, then hdr_init_preallocated. */
  static init(lowest: bigint, highest: bigint, figures: number): HdrHistogram | null {
    if (lowest < 1n || figures < 1 || 5 < figures || lowest > highest / 2n) return null;
    const largestValueWithSingleUnitResolution = 2 * 10 ** figures;
    const subBucketCountMagnitude = Math.ceil(cLog(largestValueWithSingleUnitResolution) / cLog(2));
    const subBucketHalfCountMagnitude = (subBucketCountMagnitude > 1 ? subBucketCountMagnitude : 1) - 1;
    const unitMagnitude = cLog(Number(lowest)) / cLog(2);
    if (0x7fffffff < unitMagnitude) return null;
    const subBucketCount = 2 ** (subBucketHalfCountMagnitude + 1);
    if (Math.trunc(unitMagnitude) + subBucketHalfCountMagnitude > 61) return null;
    // buckets_needed_to_cover_value
    let smallestUntrackableValue = BigInt(subBucketCount) << BigInt(Math.trunc(unitMagnitude));
    let bucketCount = 1;
    while (smallestUntrackableValue <= highest) {
      if (smallestUntrackableValue > INT64_MAX / 2n) {
        bucketCount++;
        break;
      }
      smallestUntrackableValue <<= 1n;
      bucketCount++;
    }
    return new HdrHistogram(
      lowest,
      highest,
      figures,
      Math.trunc(unitMagnitude),
      subBucketHalfCountMagnitude,
      subBucketCount,
      (bucketCount + 1) * (subBucketCount / 2)
    );
  }

  private constructor(
    lowest: bigint,
    highest: bigint,
    figures: number,
    unitMagnitude: number,
    subBucketHalfCountMagnitude: number,
    subBucketCount: number,
    countsLen: number
  ) {
    this.lowestDiscernibleValue = lowest;
    this.highestTrackableValue = highest;
    this.significantFigures = figures;
    this.unitMagnitude = unitMagnitude;
    this.subBucketHalfCountMagnitude = subBucketHalfCountMagnitude;
    this.subBucketCount = subBucketCount;
    this.subBucketHalfCount = subBucketCount / 2;
    this.subBucketMask = BigInt(subBucketCount - 1) << BigInt(unitMagnitude);
    this.countsLen = countsLen;
    this.counts = new BigInt64Array(countsLen);
  }

  /** get_bucket_index. */
  bucketIndex(value: bigint): number {
    const pow2ceiling = 64 - clz64(value | this.subBucketMask);
    return pow2ceiling - this.unitMagnitude - (this.subBucketHalfCountMagnitude + 1);
  }

  /** get_sub_bucket_index. */
  subBucketIndex(value: bigint, bucketIndex: number): number {
    return Number(BigInt.asIntN(32, value >> BigInt(bucketIndex + this.unitMagnitude)));
  }

  /** value_from_index: an int64 shift, which wraps past the top bucket. */
  valueFromIndex(bucketIndex: number, subBucketIndex: number): bigint {
    return toInt64(BigInt(subBucketIndex) << BigInt(bucketIndex + this.unitMagnitude));
  }

  /** counts_index_for. */
  countsIndexFor(value: bigint): number {
    const bucketIndex = this.bucketIndex(value);
    const subBucketIndex = this.subBucketIndex(value, bucketIndex);
    return (((bucketIndex + 1) << this.subBucketHalfCountMagnitude) + (subBucketIndex - this.subBucketHalfCount)) | 0;
  }

  /** The layout's IndexTable. */
  get table(): IndexTable {
    if (this.#table !== null) return this.#table;
    const key = `${this.unitMagnitude},${this.subBucketHalfCountMagnitude},${this.countsLen}`;
    let table = indexTables.get(key);
    if (table === undefined) {
      const length = this.countsLen;
      table = { value: [], lowest: [], highest: [], median: [] };
      for (let index = 0; index < length; index++) {
        const value = this.valueAtIndex(index);
        const bucketIndex = this.bucketIndex(value);
        const subBucketIndex = this.subBucketIndex(value, bucketIndex);
        const leq = this.valueFromIndex(bucketIndex, subBucketIndex);
        const size = this.sizeGivenBucketIndices(bucketIndex, subBucketIndex);
        table.value.push(value);
        table.lowest.push(leq);
        table.highest.push(leq > toInt64(INT64_MAX - size) ? INT64_MAX : toInt64(leq + size - 1n));
        table.median.push(toInt64(leq + (size >> 1n)));
      }
      indexTables.set(key, table);
    }
    this.#table = table;
    return table;
  }

  /** hdr_value_at_index. */
  valueAtIndex(index: number): bigint {
    let bucketIndex = (index >> this.subBucketHalfCountMagnitude) - 1;
    let subBucketIndex = (index & (this.subBucketHalfCount - 1)) + this.subBucketHalfCount;
    if (bucketIndex < 0) {
      subBucketIndex -= this.subBucketHalfCount;
      bucketIndex = 0;
    }
    return this.valueFromIndex(bucketIndex, subBucketIndex);
  }

  /** size_of_equivalent_value_range_given_bucket_indices. */
  sizeGivenBucketIndices(bucketIndex: number, subBucketIndex: number): bigint {
    const adjustedBucket = subBucketIndex >= this.subBucketCount ? bucketIndex + 1 : bucketIndex;
    return toInt64(1n << BigInt(this.unitMagnitude + adjustedBucket));
  }

  /** hdr_size_of_equivalent_value_range. */
  sizeOfEquivalentValueRange(value: bigint): bigint {
    const bucketIndex = this.bucketIndex(value);
    return this.sizeGivenBucketIndices(bucketIndex, this.subBucketIndex(value, bucketIndex));
  }

  /** lowest_equivalent_value. */
  lowestEquivalentValue(value: bigint): bigint {
    const bucketIndex = this.bucketIndex(value);
    return this.valueFromIndex(bucketIndex, this.subBucketIndex(value, bucketIndex));
  }

  /** highest_equivalent_value, clamped at INT64_MAX. */
  highestEquivalentValue(value: bigint): bigint {
    const low = this.lowestEquivalentValue(value);
    const size = this.sizeOfEquivalentValueRange(value);
    return low > toInt64(INT64_MAX - size) ? INT64_MAX : toInt64(low + size - 1n);
  }

  /** hdr_median_equivalent_value. */
  medianEquivalentValue(value: bigint): bigint {
    return toInt64(this.lowestEquivalentValue(value) + (this.sizeOfEquivalentValueRange(value) >> 1n));
  }

  /** normalize_index. */
  normalizeIndex(index: number): number {
    if (this.normalizingIndexOffset === 0) return index;
    const normalized = index - this.normalizingIndexOffset;
    const adjustment = normalized < 0 ? this.countsLen : normalized >= this.countsLen ? -this.countsLen : 0;
    return normalized + adjustment;
  }

  /** counts_get_normalised. */
  countAtNormalised(index: number): bigint {
    return this.counts[this.normalizeIndex(index)]!;
  }

  /** hdr_count_at_index. */
  countAtIndex(index: number): bigint {
    return index >>> 0 >= this.countsLen >>> 0 ? 0n : this.countAtNormalised(index);
  }

  /** hdr_count_at_value. */
  countAtValue(value: bigint): bigint {
    if (value < 0n) return 0n;
    return this.countAtIndex(this.countsIndexFor(value));
  }

  /** hdr_reset. */
  reset(): void {
    this.totalCount = 0n;
    this.minValue = INT64_MAX;
    this.maxValue = 0n;
    this.counts.fill(0n);
  }

  /** hdr_record_values over record_value_counted: counts_inc_normalised, then update_min_max. */
  recordValues(value: bigint, count: bigint): boolean {
    if (count < 0n) return false;
    if (value < 0n || this.highestTrackableValue < value) return false;
    const index = this.countsIndexFor(value);
    if (index >>> 0 >= this.countsLen >>> 0) return false;
    const normalised = this.normalizeIndex(index);
    this.counts[normalised] = this.counts[normalised]! + count;
    this.totalCount = toInt64(this.totalCount + count);
    if (value > this.maxValue) this.maxValue = value;
    if (value !== 0n && value < this.minValue) this.minValue = value;
    return true;
  }

  /** hdr_record_corrected_values. */
  recordCorrectedValues(value: bigint, count: bigint, expectedInterval: bigint): boolean {
    if (!this.recordValues(value, count)) return false;
    if (expectedInterval <= 0n || value <= expectedInterval) return true;
    for (
      let missingValue = value - expectedInterval;
      missingValue >= expectedInterval;
      missingValue -= expectedInterval
    ) {
      if (!this.recordValues(missingValue, count)) return false;
    }
    return true;
  }

  /** hdr_add: `from`'s recorded values; returns the count dropped. `from` may be this histogram. */
  add(from: HdrHistogram): bigint {
    let dropped = 0n;
    const iter = new HdrIter(from);
    while (iter.nextRecorded()) {
      if (!this.recordValues(iter.value, iter.count)) dropped += iter.count;
    }
    return dropped;
  }

  /** hdr_reset_internal_counters (_checked): total, min and max derived from the counts. */
  resetInternalCounters(): void {
    let minNonZeroIndex = -1;
    let maxIndex = -1;
    let observedTotalCount = 0n;
    for (let i = 0; i < this.countsLen; i++) {
      const countAtIndex = this.countAtNormalised(i);
      if (countAtIndex > 0n) {
        observedTotalCount =
          countAtIndex > INT64_MAX - observedTotalCount ? INT64_MAX : observedTotalCount + countAtIndex;
        maxIndex = i;
        if (minNonZeroIndex === -1 && i !== 0) minNonZeroIndex = i;
      }
    }
    this.maxValue = maxIndex === -1 ? 0n : this.table.highest[maxIndex]!;
    this.minValue = minNonZeroIndex === -1 ? INT64_MAX : this.table.value[minNonZeroIndex]!;
    this.totalCount = observedTotalCount;
  }

  /** hdr_max. */
  max(): bigint {
    return this.maxValue === 0n ? 0n : this.highestEquivalentValue(this.maxValue);
  }

  /** hdr_min over non_zero_min. */
  min(): bigint {
    if (this.totalCount === 0n || 0n < this.countAtIndex(0)) return 0n;
    return this.minValue === INT64_MAX ? INT64_MAX : this.lowestEquivalentValue(this.minValue);
  }

  /** count_at_percentile: the target cumulative count in [1, total_count]. */
  static countAtPercentile(totalCount: bigint, percentile: number): bigint {
    const requested = percentile < 100.0 ? percentile : 100.0;
    const cc = fma(requested / 100, Number(totalCount), 0.5);
    if (!(cc >= 1.0)) return 1n;
    if (cc >= Number(totalCount)) return totalCount;
    return BigInt(Math.trunc(cc));
  }

  /** get_value_from_idx_up_to_count (the block-summed scan finds the same first index). */
  valueFromIndexUpToCount(countAtPercentile: bigint): bigint {
    const target = countAtPercentile > 0n ? countAtPercentile : 1n;
    let running = 0n;
    for (let index = 0; index < this.countsLen; index++) {
      running += this.countAtNormalised(index);
      if (running >= target) return this.table.value[index]!;
    }
    return 0n;
  }

  /** hdr_value_at_percentile. */
  valueAtPercentile(percentile: number): bigint {
    if (this.totalCount === 0n) return 0n;
    const valueFromIndex = this.valueFromIndexUpToCount(HdrHistogram.countAtPercentile(this.totalCount, percentile));
    return percentile === 0.0
      ? this.lowestEquivalentValue(valueFromIndex)
      : this.highestEquivalentValue(valueFromIndex);
  }

  /** hdr_value_at_percentiles: one pass for ascending percentiles. */
  valueAtPercentiles(percentiles: readonly number[]): bigint[] {
    const length = percentiles.length;
    if (this.totalCount === 0n) return percentiles.map(() => 0n);
    const bound = (percentile: number, value: bigint): bigint =>
      percentile === 0.0 ? this.lowestEquivalentValue(value) : this.highestEquivalentValue(value);
    const values = percentiles.map((percentile) => HdrHistogram.countAtPercentile(this.totalCount, percentile));
    let total = 0n;
    let atPos = 0;
    for (let index = 0; index < this.countsLen && atPos < length; index++) {
      total += this.countAtNormalised(index);
      while (atPos < length && total >= values[atPos]!) {
        values[atPos] = bound(percentiles[atPos]!, this.table.value[index]!);
        atPos++;
      }
    }
    for (; atPos < length; atPos++) values[atPos] = bound(percentiles[atPos]!, 0n);
    return values;
  }

  /** hdr_mean: the all-values walk until every count is seen, summed in double. */
  mean(): number {
    const totalCount = this.totalCount;
    if (totalCount === 0n) return 0.0;
    let total = 0;
    let count = 0n;
    for (let index = 0; index < this.countsLen && count < totalCount; index++) {
      const atIndex = this.countAtNormalised(index);
      if (atIndex !== 0n) {
        count += atIndex;
        total = fma(Number(atIndex), Number(this.table.median[index]!), total);
      }
    }
    return total / Number(totalCount);
  }

  /** hdr_stddev: population deviation over the all-values walk. */
  stddev(): number {
    if (this.totalCount === 0n) return 0.0;
    const mean = this.mean();
    let geometricDevTotal = 0.0;
    for (let index = 0; index < this.countsLen; index++) {
      const atIndex = this.countAtNormalised(index);
      if (atIndex !== 0n) {
        const dev = Number(this.table.median[index]!) - mean;
        geometricDevTotal = fma(dev * dev, Number(atIndex), geometricDevTotal);
      }
    }
    return Math.sqrt(geometricDevTotal / Number(this.totalCount));
  }
}

/** struct hdr_iter with hdr_iter_init's, the recorded, percentile, linear and log iterations' next functions. */
class HdrIter {
  readonly h: HdrHistogram;
  countsIndex = -1;
  readonly totalCount: bigint;
  count = 0n;
  cumulativeCount = 0n;
  value = 0n;
  highestEquivalentValue = 0n;
  lowestEquivalentValue = 0n;
  medianEquivalentValue = 0n;
  valueIteratedFrom = 0n;
  valueIteratedTo = 0n;
  // specifics.percentiles
  seenLastValue = false;
  ticksPerHalfDistance = 0;
  percentileToIterateTo = 0.0;
  percentile = 0.0;
  // specifics.linear and specifics.log
  valueUnitsPerBucket = 0n;
  logBase = 0;
  countAddedInThisIterationStep = 0n;
  nextValueReportingLevel = 0n;
  nextValueReportingLevelLowestEquivalent = 0n;

  constructor(h: HdrHistogram) {
    this.h = h;
    this.totalCount = h.totalCount;
  }

  /** hdr_iter_percentile_init. */
  static percentiles(h: HdrHistogram, ticksPerHalfDistance: number): HdrIter {
    const iter = new HdrIter(h);
    iter.ticksPerHalfDistance = ticksPerHalfDistance;
    return iter;
  }

  /** hdr_iter_linear_init. */
  static linear(h: HdrHistogram, valueUnitsPerBucket: bigint): HdrIter {
    const iter = new HdrIter(h);
    iter.valueUnitsPerBucket = valueUnitsPerBucket;
    if (valueUnitsPerBucket <= 0n) {
      iter.nextValueReportingLevel = INT64_MAX;
      iter.nextValueReportingLevelLowestEquivalent = INT64_MAX;
    } else {
      iter.nextValueReportingLevel = valueUnitsPerBucket;
      iter.nextValueReportingLevelLowestEquivalent = h.lowestEquivalentValue(valueUnitsPerBucket);
    }
    return iter;
  }

  /** hdr_iter_log_init. */
  static log(h: HdrHistogram, valueUnitsFirstBucket: bigint, logBase: number): HdrIter {
    const iter = new HdrIter(h);
    iter.logBase = logBase;
    iter.nextValueReportingLevel = valueUnitsFirstBucket;
    if (valueUnitsFirstBucket <= 0n || !Number.isFinite(logBase) || logBase <= 1.0 || logBase >= 2 ** 63) {
      iter.nextValueReportingLevel = INT64_MAX;
      iter.nextValueReportingLevelLowestEquivalent = INT64_MAX;
    } else {
      iter.nextValueReportingLevelLowestEquivalent = h.lowestEquivalentValue(valueUnitsFirstBucket);
    }
    return iter;
  }

  hasNext(): boolean {
    return this.cumulativeCount < this.totalCount;
  }

  /** move_next. */
  moveNext(): boolean {
    this.countsIndex++;
    const h = this.h;
    if (this.countsIndex >= h.countsLen) return false;
    this.count = h.countAtNormalised(this.countsIndex);
    this.cumulativeCount += this.count;
    const table = h.table;
    this.lowestEquivalentValue = table.lowest[this.countsIndex]!;
    this.value = table.value[this.countsIndex]!;
    this.highestEquivalentValue = table.highest[this.countsIndex]!;
    this.medianEquivalentValue = table.median[this.countsIndex]!;
    return true;
  }

  /** peek_next_value_from_index, saturating at INT64_MAX. */
  peekNextValueFromIndex(): bigint {
    const h = this.h;
    const index = this.countsIndex + 1;
    let bucketIndex = (index >>> h.subBucketHalfCountMagnitude) - 1;
    let subBucketIndex = (index & (h.subBucketHalfCount - 1)) + h.subBucketHalfCount;
    if (bucketIndex < 0) {
      subBucketIndex -= h.subBucketHalfCount;
      bucketIndex = 0;
    }
    const shift = bucketIndex + h.unitMagnitude;
    if (shift >= 63 || BigInt(subBucketIndex >>> 0) > INT64_MAX >> BigInt(shift)) return INT64_MAX;
    return h.valueFromIndex(bucketIndex, subBucketIndex);
  }

  /** next_value_greater_than_reporting_level_upper_bound. */
  nextValueGreaterThanReportingLevelUpperBound(reportingLevelUpperBound: bigint): boolean {
    if (this.countsIndex >= this.h.countsLen) return false;
    return this.peekNextValueFromIndex() > reportingLevelUpperBound;
  }

  /** basic_iter_next. */
  basicNext(): boolean {
    if (!this.hasNext() || this.countsIndex >= this.h.countsLen) return false;
    this.moveNext();
    return true;
  }

  updateIteratedValues(newValueIteratedTo: bigint): void {
    this.valueIteratedFrom = this.valueIteratedTo;
    this.valueIteratedTo = newValueIteratedTo;
  }

  /** all_values_iter_next (hdr_iter_init). */
  next(): boolean {
    const result = this.moveNext();
    if (result) this.updateIteratedValues(this.value);
    return result;
  }

  /** recorded_iter_next (hdr_iter_recorded_init). */
  nextRecorded(): boolean {
    while (this.basicNext()) {
      if (this.count !== 0n) {
        this.updateIteratedValues(this.value);
        this.countAddedInThisIterationStep = this.count;
        return true;
      }
    }
    return false;
  }

  /** percentile_iter_next. */
  nextPercentile(): boolean {
    if (!this.hasNext()) {
      if (this.seenLastValue) return false;
      this.seenLastValue = true;
      this.percentile = 100.0;
      return true;
    }
    if (this.countsIndex === -1 && !this.basicNext()) return false;
    do {
      const currentPercentile = (100.0 * Number(this.cumulativeCount)) / Number(this.h.totalCount);
      if (this.count !== 0n && this.percentileToIterateTo <= currentPercentile) {
        this.updateIteratedValues(this.h.highestEquivalentValue(this.value));
        this.percentile = this.percentileToIterateTo;
        const temp = toInt64(castInt64(cLog(100 / (100.0 - this.percentileToIterateTo)) / cLog(2)) + 1n);
        const halfDistance = castInt64(2 ** Number(temp));
        const percentileReportingTicks = toInt64(BigInt(this.ticksPerHalfDistance) * halfDistance);
        this.percentileToIterateTo += 100.0 / Number(percentileReportingTicks);
        return true;
      }
    } while (this.basicNext());
    return true;
  }

  /** iter_linear_next. */
  nextLinear(): boolean {
    this.countAddedInThisIterationStep = 0n;
    if (
      this.hasNext() ||
      this.nextValueGreaterThanReportingLevelUpperBound(this.nextValueReportingLevelLowestEquivalent)
    ) {
      for (;;) {
        if (this.value >= this.nextValueReportingLevelLowestEquivalent) {
          this.updateIteratedValues(this.nextValueReportingLevel);
          if (this.nextValueReportingLevel === INT64_MAX) {
            this.nextValueReportingLevelLowestEquivalent = INT64_MAX;
          } else if (
            this.valueUnitsPerBucket <= 0n ||
            this.nextValueReportingLevel > INT64_MAX - this.valueUnitsPerBucket
          ) {
            this.nextValueReportingLevel = INT64_MAX;
            this.nextValueReportingLevelLowestEquivalent = this.h.lowestEquivalentValue(INT64_MAX);
          } else {
            this.nextValueReportingLevel += this.valueUnitsPerBucket;
            this.nextValueReportingLevelLowestEquivalent = this.h.lowestEquivalentValue(this.nextValueReportingLevel);
          }
          return true;
        }
        if (!this.moveNext()) return true;
        this.countAddedInThisIterationStep += this.count;
      }
    }
    return false;
  }

  /** log_iter_next. */
  nextLog(): boolean {
    this.countAddedInThisIterationStep = 0n;
    if (
      this.hasNext() ||
      this.nextValueGreaterThanReportingLevelUpperBound(this.nextValueReportingLevelLowestEquivalent)
    ) {
      for (;;) {
        if (this.value >= this.nextValueReportingLevelLowestEquivalent) {
          this.updateIteratedValues(this.nextValueReportingLevel);
          const base = castInt64(this.logBase);
          if (this.nextValueReportingLevel === INT64_MAX) {
            this.nextValueReportingLevelLowestEquivalent = INT64_MAX;
          } else if (
            base <= 1n ||
            this.nextValueReportingLevel <= 0n ||
            this.nextValueReportingLevel > INT64_MAX / base
          ) {
            this.nextValueReportingLevel = INT64_MAX;
            this.nextValueReportingLevelLowestEquivalent = this.h.lowestEquivalentValue(INT64_MAX);
          } else {
            this.nextValueReportingLevel *= base;
            this.nextValueReportingLevelLowestEquivalent = this.h.lowestEquivalentValue(this.nextValueReportingLevel);
          }
          return true;
        }
        if (!this.moveNext()) return true;
        this.countAddedInThisIterationStep += this.count;
      }
    }
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// src/histogram.cc: distributions and the QRDE estimate
// ---------------------------------------------------------------------------------------------

/** std::clamp, std::max and std::min as the C++ library compares (NaN passes clamp through). */
const clamp = (value: number, low: number, high: number): number => (value < low ? low : high < value ? high : value);
const stdMax = (a: number, b: number): number => (a < b ? b : a);
const stdMin = (a: number, b: number): number => (b < a ? b : a);

/** BetaContinuedFraction: Lentz's method (Numerical Recipes in C, 2nd edition, 6.4). */
function betaContinuedFraction(a: number, b: number, x: number): number {
  const FPMIN = 1e-30;
  const MAXIT = 200;
  const EPS = 3e-12;
  const qab = a + b;
  const qap = a + 1.0;
  const qam = a - 1.0;
  let c = 1.0;
  let d = 1.0 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1.0 / d;
  let h = d;
  for (let m = 1; m <= MAXIT; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = fma(aa, d, 1.0);
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1.0 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1.0 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = fma(aa, d, 1.0);
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1.0 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1.0 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1.0) <= EPS) break;
  }
  return h;
}

/** struct BetaParameters. */
type BetaParameters = {
  readonly a: number;
  readonly b: number;
  readonly logNormalization: number;
  readonly mean: number;
  readonly standardDeviation: number;
  readonly skewness: number;
  readonly excessKurtosis: number;
  readonly logScale: number;
  readonly symmetryPoint: number;
  readonly useAsymptoticFront: boolean;
  readonly useAsymptoticCdf: boolean;
};

/** StirlingCorrection. */
function stirlingCorrection(x: number): number {
  const inverse = 1.0 / x;
  const inverseSquared = inverse * inverse;
  return (
    inverse *
    fma(
      inverseSquared,
      fma(inverseSquared, fma(inverseSquared, -1.0 / 1680.0 + inverseSquared / 1188.0, 1.0 / 1260.0), -1.0 / 360.0),
      1.0 / 12.0
    )
  );
}

/** MakeBetaParameters. */
function makeBetaParameters(a: number, b: number, approximateLargeShapes: boolean): BetaParameters {
  const sum = a + b;
  const mean = a / sum;
  const useAsymptoticFront = approximateLargeShapes && a >= 8.0 && b >= 8.0;
  const useAsymptoticCdf = approximateLargeShapes && (a * b) / sum >= 25000.0;
  const variance = (mean * (1.0 - mean)) / (sum + 1.0);
  const skewness = (2.0 * (b - a) * Math.sqrt(sum + 1.0)) / ((sum + 2.0) * Math.sqrt(a * b));
  const excessKurtosis =
    (6.0 * fma((a - b) * (a - b), sum + 1.0, -(a * b * (sum + 2.0)))) / (a * b * (sum + 2.0) * (sum + 3.0));
  return {
    a,
    b,
    logNormalization: useAsymptoticFront ? 0.0 : cLgamma(sum) - cLgamma(a) - cLgamma(b),
    mean,
    standardDeviation: Math.sqrt(variance),
    skewness,
    excessKurtosis,
    logScale: useAsymptoticFront
      ? fma(0.5, cLog((sum * mean * (1.0 - mean)) / (2.0 * Math.PI)), stirlingCorrection(sum)) -
        stirlingCorrection(a) -
        stirlingCorrection(b)
      : 0.0,
    symmetryPoint: (a + 1.0) / (sum + 2.0),
    useAsymptoticFront,
    useAsymptoticCdf
  };
}

/** ReflectBetaParameters. */
function reflectBetaParameters(params: BetaParameters): BetaParameters {
  return {
    a: params.b,
    b: params.a,
    logNormalization: params.logNormalization,
    mean: 1.0 - params.mean,
    standardDeviation: params.standardDeviation,
    skewness: -params.skewness,
    excessKurtosis: params.excessKurtosis,
    logScale: params.logScale,
    symmetryPoint: 1.0 - params.symmetryPoint,
    useAsymptoticFront: params.useAsymptoticFront,
    useAsymptoticCdf: params.useAsymptoticCdf
  };
}

/** BetaFront. */
function betaFront(params: BetaParameters, x: number): number {
  if (x <= 0.0 || x >= 1.0) return 0.0;
  let logFront: number;
  if (params.useAsymptoticFront) {
    logFront =
      fma(
        params.a,
        cLog1p((x - params.mean) / params.mean),
        params.b * cLog1p((params.mean - x) / (1.0 - params.mean))
      ) + params.logScale;
  } else {
    logFront = fma(params.b, cLog(1.0 - x), fma(params.a, cLog(x), params.logNormalization));
  }
  return cExp(logFront);
}

const SQRT2 = Math.SQRT2;
const SQRT_2PI = Math.sqrt(2.0 * Math.PI);

/** AsymptoticBetaCdf: an Edgeworth expansion; `front` receives the density term when asked for. */
function asymptoticBetaCdf(params: BetaParameters, x: number, front: { value: number } | null): number {
  const z = (x - params.mean) / params.standardDeviation;
  const normalCdf = 0.5 * cErfc(-z / SQRT2);
  if (Math.abs(z) >= 8.0) {
    if (front !== null) front.value = 0.0;
    return normalCdf;
  }
  const z2 = z * z;
  const z3 = z2 * z;
  const normalPdf = cExp(-0.5 * z2) / SQRT_2PI;
  if (front !== null) {
    const z4 = z2 * z2;
    const z6 = z3 * z3;
    const densityCorrection = fma(
      (params.skewness * params.skewness) / 72.0,
      fma(45.0, z2, fma(-15.0, z4, z6)) - 15.0,
      fma(params.excessKurtosis / 24.0, fma(-6.0, z2, z4) + 3.0, fma(params.skewness / 6.0, fma(-3.0, z, z3), 1.0))
    );
    front.value = ((x * (1.0 - x) * normalPdf) / params.standardDeviation) * stdMax(0.0, densityCorrection);
  }
  const correction = fma(
    -((params.skewness * params.skewness) / 72.0),
    fma(15.0, z, fma(z3, z2, -(10.0 * z3))),
    fma(params.skewness / 6.0, 1.0 - z2, -((params.excessKurtosis / 24.0) * fma(-3.0, z, z3)))
  );
  return clamp(fma(normalPdf, correction, normalCdf), 0.0, 1.0);
}

/** RegularizedIncompleteBeta: I_x(a, b), with BetaFront's value in `front` when asked for. */
function regularizedIncompleteBeta(params: BetaParameters, x: number, front: { value: number } | null = null): number {
  if (front !== null) front.value = 0.0;
  if (x <= 0.0) return 0.0;
  if (x >= 1.0) return 1.0;
  if (params.useAsymptoticCdf) return asymptoticBetaCdf(params, x, front);
  const value = betaFront(params, x);
  if (front !== null) front.value = value;
  if (x < params.symmetryPoint) return (value * betaContinuedFraction(params.a, params.b, x)) / params.a;
  return 1.0 - (value * betaContinuedFraction(params.b, params.a, 1.0 - x)) / params.b;
}

/** NormalCdf. */
const normalCdf = (x: number): number => 0.5 * cErfc((-x * SQRT2) / 2.0);

/** StudentTCdf. */
function studentTCdf(t: number, df: number): number {
  const squared = t * t;
  const denominator = df + squared;
  if (squared < df) {
    const ibeta = regularizedIncompleteBeta(makeBetaParameters(0.5, df / 2.0, false), squared / denominator);
    return t >= 0.0 ? 0.5 + 0.5 * ibeta : 0.5 - 0.5 * ibeta;
  }
  const ibeta = regularizedIncompleteBeta(makeBetaParameters(df / 2.0, 0.5, false), df / denominator);
  return t >= 0.0 ? 1.0 - 0.5 * ibeta : 0.5 * ibeta;
}

/** StudentTUpperQuantile: bisection on the lower tail. */
function studentTUpperQuantile(p: number, df: number): number {
  let lo = 0.0;
  let hi = 1.0;
  while (studentTCdf(-hi, df) > p) hi *= 2.0;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2.0;
    if (studentTCdf(-mid, df) > p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2.0;
}

/** BinomialCdf: P(X <= k) = I_{1-p}(n - k, k + 1). */
function binomialCdf(k: bigint, n: bigint, p: number): number {
  if (k < 0n) return 0.0;
  if (k >= n) return 1.0;
  return regularizedIncompleteBeta(makeBetaParameters(Number(n - k), Number(k + 1n), false), 1.0 - p);
}

/** Histogram::RecordedBucket, with the int64 counts as the C++ casts them to double. */
type RecordedBucket = {
  readonly value: number;
  readonly resolution: number;
  readonly count: bigint;
  readonly countValue: number;
  readonly cumulativeValue: number;
  /** static_cast<double>(total_count - cumulative_count). */
  readonly remainingValue: number;
};

/** Histogram::RecordedSnapshot. */
type RecordedSnapshot = { readonly buckets: readonly RecordedBucket[]; readonly totalCount: bigint };
const EMPTY_SNAPSHOT: RecordedSnapshot = { buckets: [], totalCount: 0n };

/** Histogram::BuildRecordedSnapshot. */
function buildRecordedSnapshot(h: HdrHistogram): RecordedSnapshot {
  const totalCount = h.totalCount;
  if (totalCount === 0n) return { buckets: [], totalCount };
  const buckets: RecordedBucket[] = [];
  const iter = new HdrIter(h);
  while (iter.nextRecorded()) {
    buckets.push({
      value: Number(iter.medianEquivalentValue),
      resolution: Number(h.sizeOfEquivalentValueRange(iter.value)),
      count: iter.count,
      countValue: Number(iter.count),
      cumulativeValue: Number(iter.cumulativeCount),
      remainingValue: Number(toInt64(totalCount - iter.cumulativeCount))
    });
  }
  return { buckets, totalCount };
}

/** QrdeDequantization: kNone, kHdr, kAll. */
const QRDE_NONE = 0;
const QRDE_HDR = 1;
const QRDE_ALL = 2;
const QRDE_MODE_NAMES = ["none", "hdr", "all"] as const;

/** QrdeShouldDequantize. */
const qrdeShouldDequantize = (bucket: RecordedBucket, dequantization: number): boolean =>
  bucket.count > 1n && (dequantization === QRDE_ALL || (dequantization === QRDE_HDR && bucket.resolution > 1.0));

/** QrdeBucketRange. */
function qrdeBucketRange(snapshot: RecordedSnapshot, index: number, dequantization: number): [number, number] {
  const bucket = snapshot.buckets[index]!;
  if (!qrdeShouldDequantize(bucket, dequantization)) return [bucket.value, bucket.value];
  const halfResolution = bucket.resolution / 2.0;
  if (snapshot.buckets.length === 1) return [bucket.value - halfResolution, bucket.value + halfResolution];
  if (index === 0) return [bucket.value, bucket.value + halfResolution];
  if (index + 1 === snapshot.buckets.length) return [bucket.value - halfResolution, bucket.value];
  return [bucket.value - halfResolution, bucket.value + halfResolution];
}

/** QrdeExactSupport: the buckets outside which both beta tails hold under 2^-80; null where it returns false. */
function qrdeExactSupport(
  snapshot: RecordedSnapshot,
  params: BetaParameters,
  reflected: BetaParameters,
  count: number
): [number, number] | null {
  const tailMass = 2 ** -80;
  const buckets = snapshot.buckets;
  let lo = 0;
  let hi = buckets.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const cdf = regularizedIncompleteBeta(params, buckets[mid]!.cumulativeValue / count);
    if (!Number.isFinite(cdf)) return null;
    if (cdf < tailMass) lo = mid + 1;
    else hi = mid;
  }
  if (lo === buckets.length) return null;
  const first = lo;
  lo = first;
  hi = buckets.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const survival = regularizedIncompleteBeta(reflected, buckets[mid]!.remainingValue / count);
    if (!Number.isFinite(survival)) return null;
    if (survival > tailMass) lo = mid + 1;
    else hi = mid;
  }
  if (lo === buckets.length || lo < first) return null;
  return [first, lo + 1];
}

/** std::lower_bound over the buckets' cumulative counts as doubles. */
function lowerBoundCumulative(buckets: readonly RecordedBucket[], from: number, cumulative: number): number {
  let first = from;
  let length = buckets.length - from;
  while (length > 0) {
    const half = Math.floor(length / 2);
    if (buckets[first + half]!.cumulativeValue < cumulative) {
      first += half + 1;
      length -= half + 1;
    } else {
      length = half;
    }
  }
  return first;
}

/** QrdeQuantile: the Harrell-Davis quantile, each bucket weighted by its beta mass. */
function qrdeQuantile(snapshot: RecordedSnapshot, p: number, dequantization: number): number {
  const buckets = snapshot.buckets;
  const count = Number(snapshot.totalCount);
  const a = (count + 1.0) * p;
  const b = (count + 1.0) * (1.0 - p);
  const massParams = makeBetaParameters(a, b, true);
  const reflectedParams = reflectBetaParameters(massParams);

  let beginIndex = 0;
  let endIndex = buckets.length;
  if (massParams.useAsymptoticCdf) {
    const supportDeviations = 12.0;
    const lowerRank = stdMax(0.0, fma(-supportDeviations, massParams.standardDeviation, massParams.mean));
    const upperRank = stdMin(1.0, fma(supportDeviations, massParams.standardDeviation, massParams.mean));
    const first = lowerBoundCumulative(buckets, 0, lowerRank * count);
    const last = lowerBoundCumulative(buckets, first, upperRank * count);
    beginIndex = first;
    if (last !== buckets.length) endIndex = last + 1;
  } else if (buckets.length >= 512) {
    const support = qrdeExactSupport(snapshot, massParams, reflectedParams, count);
    if (support !== null) [beginIndex, endIndex] = support;
  }

  const dequantize = dequantization !== QRDE_NONE;
  const lowerEndpoint = qrdeBucketRange(snapshot, 0, dequantization)[0];
  const upperEndpoint = qrdeBucketRange(snapshot, buckets.length - 1, dequantization)[1];

  let previousCdf = 0.0;
  let previousSurvival = 0.0;
  let previousFront = 0.0;
  let previousCount = beginIndex === 0 ? 0 : buckets[beginIndex - 1]!.cumulativeValue;
  const front = { value: 0.0 };
  if (previousCount !== 0) {
    previousCdf = regularizedIncompleteBeta(massParams, previousCount / count, dequantize ? front : null);
    previousFront = dequantize ? front.value : 0.0;
    if (!Number.isFinite(previousCdf) || (dequantize && !Number.isFinite(previousFront))) {
      beginIndex = 0;
      endIndex = buckets.length;
      previousCount = 0;
      previousCdf = 0.0;
      previousFront = 0.0;
    } else {
      previousCdf = clamp(previousCdf, 0.0, 1.0);
    }
  }

  let quantile = lowerEndpoint * previousCdf;
  let usingSurvival = false;
  for (let i = beginIndex; i < endIndex; i++) {
    const bucket = buckets[i]!;
    const u0 = previousCount / count;
    const u1 = bucket.cumulativeValue / count;
    front.value = 0.0;
    let mass: number;
    if (u1 <= massParams.symmetryPoint) {
      const cdf = clamp(regularizedIncompleteBeta(massParams, u1, dequantize ? front : null), previousCdf, 1.0);
      mass = cdf - previousCdf;
      previousCdf = cdf;
    } else {
      let survival = regularizedIncompleteBeta(
        reflectedParams,
        bucket.remainingValue / count,
        dequantize ? front : null
      );
      if (usingSurvival) {
        survival = clamp(survival, 0.0, previousSurvival);
        mass = previousSurvival - survival;
      } else {
        survival = clamp(survival, 0.0, 1.0 - previousCdf);
        mass = 1.0 - previousCdf - survival;
        usingSurvival = true;
      }
      previousSurvival = survival;
    }

    if (!qrdeShouldDequantize(bucket, dequantization)) {
      quantile = fma(bucket.value, mass, quantile);
    } else {
      // I_x(a + 1, b) = I_x(a, b) - front / a: the first moment within this rank interval.
      const sum = a + b;
      const rankWidth = bucket.countValue / count;
      const localMoment = clamp(fma(a / sum - u0, mass, -((front.value - previousFront) / sum)), 0.0, rankWidth * mass);
      const [lower, upper] = qrdeBucketRange(snapshot, i, dequantization);
      quantile += fma(lower, mass, ((upper - lower) * localMoment) / rankWidth);
    }
    previousFront = front.value;
    previousCount = bucket.cumulativeValue;
  }

  const remainingMass = usingSurvival ? previousSurvival : 1.0 - previousCdf;
  return fma(upperEndpoint, clamp(remainingMass, 0.0, 1.0), quantile);
}

/** CalculateQrde: quantiles at the probabilities, made monotone, and the densities between them. */
function calculateQrde(snapshot: RecordedSnapshot, probabilities: readonly number[], dequantization: number) {
  const quantiles: number[] = [];
  const densities: number[] = [];
  let corrections = 0;
  if (snapshot.buckets.length === 0) return { quantiles, densities, corrections };
  quantiles.length = probabilities.length;
  quantiles.fill(0);
  quantiles[0] = qrdeBucketRange(snapshot, 0, dequantization)[0];
  quantiles[probabilities.length - 1] = qrdeBucketRange(snapshot, snapshot.buckets.length - 1, dequantization)[1];
  for (let i = 1; i + 1 < probabilities.length; i++) {
    let value = qrdeQuantile(snapshot, probabilities[i]!, dequantization);
    value = clamp(value, quantiles[0]!, quantiles[probabilities.length - 1]!);
    if (value < quantiles[i - 1]!) {
      value = quantiles[i - 1]!;
      corrections++;
    }
    quantiles[i] = value;
  }
  for (let i = 0; i + 1 < probabilities.length; i++) {
    const width = quantiles[i + 1]! - quantiles[i]!;
    const probabilityMass = probabilities[i + 1]! - probabilities[i]!;
    densities.push(width === 0.0 ? Number.POSITIVE_INFINITY : probabilityMass / width);
  }
  return { quantiles, densities, corrections };
}

// ---------------------------------------------------------------------------------------------
// src/histogram.cc: the minimal CBOR (RFC 8949) of Histogram::Export and Histogram::Import
// ---------------------------------------------------------------------------------------------

const CBOR_UINT = 0 << 5;
const CBOR_ARRAY = 4 << 5;
const CBOR_MAP = 5 << 5;
const CBOR_FLOAT64 = 0xfb;

/** CborWriteUint. */
function cborWriteUint(out: number[], major: number, value: bigint): void {
  if (value <= 23n) {
    out.push(major | Number(value));
    return;
  }
  const [info, bytes] =
    value <= 0xffn ? [24, 1] : value <= 0xffffn ? [25, 2] : value <= 0xffffffffn ? [26, 4] : [27, 8];
  out.push(major | info);
  for (let i = bytes - 1; i >= 0; i--) out.push(Number((value >> BigInt(8 * i)) & 0xffn));
}

/** CborWriteFloat64: network byte order. */
function cborWriteFloat64(out: number[], value: number): void {
  out.push(CBOR_FLOAT64);
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  for (let i = 0; i < 8; i++) out.push(view.getUint8(i));
}

/** The decoder's read position over the data, `p` and `end` in the C++. */
type CborCursor = { readonly data: Uint8Array; p: number; readonly end: number };

/** CborReadUint: the argument of any major type; null where it returns false. */
function cborReadUint(cursor: CborCursor): bigint | null {
  if (cursor.p >= cursor.end) return null;
  const info = cursor.data[cursor.p++]! & 0x1f;
  if (info <= 23) return BigInt(info);
  if (info > 27) return null;
  const bytes = 1 << (info - 24);
  if (cursor.p + bytes > cursor.end) return null;
  let value = 0n;
  for (let i = 0; i < bytes; i++) value = (value << 8n) | BigInt(cursor.data[cursor.p + i]!);
  cursor.p += bytes;
  return value;
}

/** CborReadFloat64. */
function cborReadFloat64(cursor: CborCursor): number | null {
  if (cursor.p >= cursor.end || cursor.data[cursor.p] !== CBOR_FLOAT64) return null;
  cursor.p++;
  if (cursor.p + 8 > cursor.end) return null;
  const view = new DataView(new ArrayBuffer(8));
  for (let i = 0; i < 8; i++) view.setUint8(i, cursor.data[cursor.p + i]!);
  cursor.p += 8;
  return view.getFloat64(0);
}

/** CborReadArgument: an item of the given major type. */
function cborReadArgument(cursor: CborCursor, major: number): bigint | null {
  if (cursor.p >= cursor.end || (cursor.data[cursor.p]! & 0xe0) !== major) return null;
  return cborReadUint(cursor);
}

/** CborReadInt64 and CborReadInt32: an unsigned integer within the type's non-negative range. */
function cborReadBounded(cursor: CborCursor, max: bigint): bigint | null {
  const value = cborReadArgument(cursor, CBOR_UINT);
  return value === null || value > max ? null : value;
}
const INT32_MAX = 0x7fffffffn;

/** CborReadNumber: a float64 or an unsigned integer. */
function cborReadNumber(cursor: CborCursor): number | null {
  if (cursor.p >= cursor.end) return null;
  if (cursor.data[cursor.p] === CBOR_FLOAT64) return cborReadFloat64(cursor);
  const value = cborReadArgument(cursor, CBOR_UINT);
  return value === null ? null : Number(value);
}

/** CborSkipItem: one well-formed item and any nested within it, at most 16 deep. */
function cborSkipItem(cursor: CborCursor, depth = 0): boolean {
  if (cursor.p >= cursor.end || depth > 16) return false;
  const major = cursor.data[cursor.p]! >> 5;
  const info = cursor.data[cursor.p]! & 0x1f;
  if (major === 7) {
    let extra: number;
    if (info <= 23) extra = 0;
    else if (info <= 27) extra = 1 << (info - 24);
    else return false;
    cursor.p++;
    if (cursor.end - cursor.p < extra) return false;
    cursor.p += extra;
    return true;
  }
  const arg = cborReadUint(cursor);
  if (arg === null) return false;
  switch (major) {
    case 0:
    case 1:
      return true;
    case 2:
    case 3:
      if (arg > BigInt(cursor.end - cursor.p)) return false;
      cursor.p += Number(arg);
      return true;
    case 4:
    case 5: {
      if (arg > BigInt(cursor.end - cursor.p)) return false;
      const items = major === 4 ? arg : arg * 2n;
      for (let i = 0n; i < items; i++) if (!cborSkipItem(cursor, depth + 1)) return false;
      return true;
    }
    case 6:
      return cborSkipItem(cursor, depth + 1);
  }
  return false;
}

/** Format version 2 ignores unknown keys; version 1 data rejects them. */
const EXPORT_VERSION = 2n;
const STRICT_EXPORT_VERSION = 1n;
const KEY = {
  version: 0,
  lowest: 1,
  highest: 2,
  figures: 3,
  totalCount: 4,
  min: 5,
  max: 6,
  normOffset: 7,
  convRatio: 8,
  countsLen: 9,
  counts: 10,
  ewma: 11
} as const;
const EWMA_KEY = { alpha: 0, mean: 1, variance: 2, errorRate: 3, threshold: 4 } as const;

// ---------------------------------------------------------------------------------------------
// src/histogram.cc and histogram-inl.h: class Histogram, the native state a binding object holds
// ---------------------------------------------------------------------------------------------

/** Histogram::Options. */
type HistogramOptions = {
  readonly lowest: bigint;
  readonly highest: bigint;
  readonly figures: number;
  readonly halfLife?: number;
  readonly threshold?: bigint;
};

/** Histogram::DiffError other than kNone (kOutOfMemory cannot arise here). */
type DiffError = "incompatible" | "reset" | "not-earlier";

/** class Histogram: the HDR histogram with exceeds, the delta clock, the reset count and EWMA state. */
class NativeHistogram {
  readonly hdr: HdrHistogram;
  prev = 0n;
  exceeds = 0n;
  /** Incremented whenever recorded values are removed by Reset() or Subtract(). */
  resetCount = 0;
  ewmaAlpha = 0;
  ewmaMean = 0;
  ewmaVariance = 0;
  ewmaInitialized = false;
  threshold: bigint;
  ewmaErrorRate = 0;
  mutationGeneration = 0;
  recordedSnapshotCache: RecordedSnapshot | null = null;

  /** Histogram::Histogram: alpha = 1 - 2^(-1/halfLife); EWMA is off for halfLife <= 0. */
  constructor(hdr: HdrHistogram, options: { readonly halfLife?: number; readonly threshold?: bigint }) {
    this.hdr = hdr;
    const halfLife = options.halfLife ?? 0;
    if (halfLife > 0) this.ewmaAlpha = 1.0 - cExp(-cLog(2.0) / halfLife);
    this.threshold = options.threshold ?? 0n;
  }

  /** Histogram::Create: null where hdr_init fails. */
  static create(options: HistogramOptions): NativeHistogram | null {
    const hdr = HdrHistogram.init(options.lowest, options.highest, options.figures);
    return hdr === null ? null : new NativeHistogram(hdr, options);
  }

  /** Histogram::CreateWithSameLayout: default options, so no EWMA. */
  createWithSameLayout(): NativeHistogram {
    return NativeHistogram.create({
      lowest: this.hdr.lowestDiscernibleValue,
      highest: this.hdr.highestTrackableValue,
      figures: this.hdr.significantFigures
    })!;
  }

  /** CopyRecordedData. */
  static copyRecordedData(target: HdrHistogram, source: HdrHistogram): void {
    check(target.countsLen === source.countsLen, "target->counts_len == source->counts_len");
    target.minValue = source.minValue;
    target.maxValue = source.maxValue;
    target.normalizingIndexOffset = source.normalizingIndexOffset;
    target.conversionRatio = source.conversionRatio;
    target.totalCount = source.totalCount;
    target.counts.set(source.counts);
  }

  /** Histogram::Clone: every recorded and statistical member; not the recorded snapshot cache. */
  clone(): NativeHistogram {
    const clone = this.createWithSameLayout();
    NativeHistogram.copyRecordedData(clone.hdr, this.hdr);
    clone.prev = this.prev;
    clone.exceeds = this.exceeds;
    clone.resetCount = this.resetCount;
    clone.ewmaAlpha = this.ewmaAlpha;
    clone.ewmaMean = this.ewmaMean;
    clone.ewmaVariance = this.ewmaVariance;
    clone.ewmaInitialized = this.ewmaInitialized;
    clone.threshold = this.threshold;
    clone.ewmaErrorRate = this.ewmaErrorRate;
    return clone;
  }

  /** Histogram::Diff: the values recorded after `other`, an earlier copy of this histogram, was taken. */
  diff(other: NativeHistogram): NativeHistogram | DiffError {
    if (!this.isCompatible(other) || this.hdr.normalizingIndexOffset !== other.hdr.normalizingIndexOffset)
      return "incompatible";
    const diff = this.createWithSameLayout();
    NativeHistogram.copyRecordedData(diff.hdr, this.hdr);
    diff.exceeds = this.exceeds;
    if (this.resetCount !== other.resetCount) return "reset";
    if (diff.exceeds < other.exceeds) return "not-earlier";
    const target = diff.hdr.counts;
    const source = other.hdr.counts;
    for (let i = 0; i < diff.hdr.countsLen; i++) {
      if (target[i]! < source[i]!) return "not-earlier";
      target[i] = target[i]! - source[i]!;
    }
    diff.exceeds -= other.exceeds;
    diff.hdr.resetInternalCounters();
    return diff;
  }

  /** Histogram::IsCompatible. */
  isCompatible(other: NativeHistogram): boolean {
    return (
      this.hdr.countsLen === other.hdr.countsLen &&
      this.hdr.lowestDiscernibleValue === other.hdr.lowestDiscernibleValue &&
      this.hdr.highestTrackableValue === other.hdr.highestTrackableValue &&
      this.hdr.significantFigures === other.hdr.significantFigures
    );
  }

  /** Histogram::UpdateEwma. */
  updateEwma(value: number): void {
    const alpha = this.ewmaAlpha;
    if (alpha <= 0) return;
    if (!this.ewmaInitialized) {
      this.ewmaMean = value;
      this.ewmaVariance = 0;
      this.ewmaInitialized = true;
      if (this.threshold > 0n) this.ewmaErrorRate = value > Number(this.threshold) ? 1.0 : 0.0;
      return;
    }
    const diff = value - this.ewmaMean;
    this.ewmaMean = fma(alpha, diff, this.ewmaMean);
    this.ewmaVariance = (1.0 - alpha) * fma(alpha * diff, diff, this.ewmaVariance);
    if (this.threshold > 0n) {
      const exceeded = value > Number(this.threshold) ? 1.0 : 0.0;
      this.ewmaErrorRate = fma(alpha, exceeded - this.ewmaErrorRate, this.ewmaErrorRate);
    }
  }

  /** Histogram::InvalidateRecordedSnapshot. */
  invalidateRecordedSnapshot(): void {
    this.mutationGeneration++;
    this.recordedSnapshotCache = null;
  }

  /** Histogram::Reset. */
  reset(): void {
    this.hdr.reset();
    this.invalidateRecordedSnapshot();
    this.resetCount++;
    this.exceeds = 0n;
    this.prev = 0n;
    this.ewmaMean = 0;
    this.ewmaVariance = 0;
    this.ewmaErrorRate = 0;
    this.ewmaInitialized = false;
  }

  /** Histogram::Record. */
  record(value: bigint): boolean {
    const recorded = this.hdr.recordValues(value, 1n);
    if (!recorded) this.exceeds++;
    else {
      this.invalidateRecordedSnapshot();
      this.updateEwma(Number(value));
    }
    return recorded;
  }

  /** Histogram::RecordCorrected: a failure after some missing values were recorded leaves them and the cache. */
  recordCorrected(value: bigint, expectedInterval: bigint): boolean {
    const recorded = this.hdr.recordCorrectedValues(value, 1n, expectedInterval);
    if (!recorded) this.exceeds++;
    else {
      this.invalidateRecordedSnapshot();
      this.updateEwma(Number(value));
    }
    return recorded;
  }

  /** Histogram::RecordDelta: the time since the previous call, from the second call on. */
  recordDelta(time: bigint): bigint {
    let delta = 0n;
    if (this.prev > 0n) {
      check(time >= this.prev, "time >= prev_");
      delta = toInt64(time - this.prev);
      if (!this.hdr.recordValues(delta, 1n)) this.exceeds++;
      else {
        this.invalidateRecordedSnapshot();
        this.updateEwma(Number(delta));
      }
    }
    this.prev = time;
    return delta;
  }

  /** Histogram::Add: hdr_add's dropped count; `other` may be this histogram. */
  add(other: NativeHistogram): number {
    this.exceeds += other.exceeds;
    if (other.prev > this.prev) this.prev = other.prev;
    const dropped = Number(this.hdr.add(other.hdr));
    this.invalidateRecordedSnapshot();
    return dropped;
  }

  /** Histogram::Subtract: counts below zero clamp to it, their total returned as dropped. */
  subtract(other: NativeHistogram): number {
    let dropped = 0n;
    const length = Math.min(this.hdr.countsLen, other.hdr.countsLen);
    const counts = this.hdr.counts;
    for (let i = 0; i < length; i++) {
      let count = toInt64(counts[i]! - other.hdr.counts[i]!);
      if (count < 0n) {
        dropped += -count;
        count = 0n;
      }
      counts[i] = count;
    }
    this.hdr.resetInternalCounters();
    this.invalidateRecordedSnapshot();
    this.resetCount++;
    this.exceeds = this.exceeds > other.exceeds ? this.exceeds - other.exceeds : 0n;
    return Number(toInt64(dropped));
  }

  /** Histogram::Min: INT64_MAX while empty. */
  min(): bigint {
    return this.hdr.totalCount === 0n ? INT64_MAX : this.hdr.min();
  }

  /** Histogram::Mean and Histogram::Stddev: NaN while empty. */
  mean(): number {
    return this.hdr.totalCount === 0n ? Number.NaN : this.hdr.mean();
  }
  stddev(): number {
    return this.hdr.totalCount === 0n ? Number.NaN : this.hdr.stddev();
  }

  /** Histogram::Percentile. */
  percentile(percentile: number): bigint {
    check(percentile > 0, "percentile > 0");
    check(percentile <= 100, "percentile <= 100");
    return this.hdr.valueAtPercentile(percentile);
  }

  /** Histogram::Percentiles: hdr_iter_percentile_init(h, 1). */
  percentiles(emit: (percentile: number, value: bigint) => void): void {
    const iter = HdrIter.percentiles(this.hdr, 1);
    while (iter.nextPercentile()) emit(iter.percentile, iter.value);
  }

  /** Histogram::Cdf: the cumulative fraction up to the first bucket whose range reaches `value`. */
  cdf(value: bigint): number {
    const total = this.hdr.totalCount;
    if (total === 0n) return 0.0;
    const iter = new HdrIter(this.hdr);
    while (iter.next()) {
      if (iter.highestEquivalentValue >= value) return Number(iter.cumulativeCount) / Number(total);
      if (iter.cumulativeCount >= total) break;
    }
    return 1.0;
  }

  /** The second pass Skewness and Kurtosis share: central moments 2 and `order` over the recorded buckets. */
  #moments(order: 3 | 4): [number, number] {
    const h = this.hdr;
    const mean = h.mean();
    let m2 = 0.0;
    let mk = 0.0;
    const iter = new HdrIter(h);
    while (iter.nextRecorded()) {
      const dev = Number(iter.medianEquivalentValue) - mean;
      const d2 = dev * dev;
      const count = Number(iter.count);
      m2 = fma(count, d2, m2);
      mk = fma(count * d2, order === 3 ? dev : d2, mk);
    }
    return [m2, mk];
  }

  /** Histogram::Skewness: 0 below three values or without variance. */
  skewness(): number {
    const total = this.hdr.totalCount;
    if (total < 3n) return 0.0;
    const [m2, m3] = this.#moments(3);
    const n = Number(total);
    const variance = m2 / n;
    if (variance === 0.0) return 0.0;
    const s3 = variance * Math.sqrt(variance);
    return m3 / n / s3;
  }

  /** Histogram::Kurtosis: excess kurtosis; 0 below four values or without variance. */
  kurtosis(): number {
    const total = this.hdr.totalCount;
    if (total < 4n) return 0.0;
    const [m2, m4] = this.#moments(4);
    const n = Number(total);
    const variance = m2 / n;
    if (variance === 0.0) return 0.0;
    const s4 = variance * variance;
    return m4 / n / s4 - 3.0;
  }

  /** The two histograms' counts at index i, 0 past either one's end, for the two-sample tests. */
  static #pairs(a: NativeHistogram, b: NativeHistogram, visit: (c1: bigint, c2: bigint) => void): void {
    const length = Math.max(a.hdr.countsLen, b.hdr.countsLen);
    for (let i = 0; i < length; i++)
      visit(i < a.hdr.countsLen ? a.hdr.counts[i]! : 0n, i < b.hdr.countsLen ? b.hdr.counts[i]! : 0n);
  }

  /** Histogram::KsTest: the Kolmogorov-Smirnov statistic over the raw counts. */
  ksTest(other: NativeHistogram): number {
    if (this === other) return 0.0;
    const n1 = this.hdr.totalCount;
    const n2 = other.hdr.totalCount;
    if (n1 === 0n || n2 === 0n) return 0.0;
    let maxD = 0.0;
    let cum1 = 0n;
    let cum2 = 0n;
    NativeHistogram.#pairs(this, other, (c1, c2) => {
      cum1 += c1;
      cum2 += c2;
      const cdf1 = Number(cum1) / Number(n1);
      const cdf2 = Number(cum2) / Number(n2);
      const d = cdf1 > cdf2 ? cdf1 - cdf2 : cdf2 - cdf1;
      if (d > maxD) maxD = d;
    });
    return maxD;
  }

  /** Histogram::MeanCI: Student's t interval on the mean. */
  meanCI(confidence: number): [number, number, number] {
    const count = this.hdr.totalCount;
    if (count === 0n) return [Number.NaN, Number.NaN, Number.NaN];
    const mean = this.hdr.mean();
    if (count < 2n) return [mean, Number.NaN, Number.NaN];
    const stddev = this.hdr.stddev();
    if (stddev === 0.0) return [mean, mean, mean];
    const variance = (stddev * stddev * Number(count)) / Number(count - 1n);
    const standardError = Math.sqrt(variance / Number(count));
    const alpha = 1.0 - confidence;
    const tCrit = studentTUpperQuantile(alpha / 2.0, Number(count - 1n));
    const margin = tCrit * standardError;
    return [mean, mean - margin, mean + margin];
  }

  /** Histogram::WelchTest: [t, df, p, ci lower, ci upper]. */
  welchTest(other: NativeHistogram, confidence: number): [number, number, number, number, number] {
    if (this === other) return [0, 0, 1, 0, 0];
    const n1 = this.hdr.totalCount;
    const n2 = other.hdr.totalCount;
    if (n1 < 2n || n2 < 2n) return [0, 0, 1, 0, 0];
    const mean1 = this.hdr.mean();
    const mean2 = other.hdr.mean();
    const sd1 = this.hdr.stddev();
    const sd2 = other.hdr.stddev();
    const var1 = (sd1 * sd1 * Number(n1)) / Number(n1 - 1n);
    const var2 = (sd2 * sd2 * Number(n2)) / Number(n2 - 1n);
    const se1 = var1 / Number(n1);
    const se2 = var2 / Number(n2);
    const seSum = se1 + se2;
    if (seSum === 0.0) return [0, 0, 1, 0, 0];
    const t = (mean1 - mean2) / Math.sqrt(seSum);
    const df = (seSum * seSum) / ((se1 * se1) / Number(n1 - 1n) + (se2 * se2) / Number(n2 - 1n));
    const p = 2.0 * studentTCdf(-Math.abs(t), df);
    const alpha = 1.0 - confidence;
    const tCrit = studentTUpperQuantile(alpha / 2.0, df);
    const margin = tCrit * Math.sqrt(seSum);
    const diff = mean1 - mean2;
    return [t, df, p, diff - margin, diff + margin];
  }

  /** Concordant and tied pairs over the raw counts, as MannWhitneyTest and CliffsD count them. */
  static #concordance(a: NativeHistogram, b: NativeHistogram): [number, number] {
    let cum2 = 0n;
    let concordant = 0.0;
    let tied = 0.0;
    NativeHistogram.#pairs(a, b, (c1, c2) => {
      concordant = fma(Number(c1), Number(cum2), concordant);
      tied = fma(Number(c1), Number(c2), tied);
      cum2 += c2;
    });
    return [concordant, tied];
  }

  /** Histogram::MannWhitneyTest: [U, z, p] with the tie-corrected normal approximation. */
  mannWhitneyTest(other: NativeHistogram): [number, number, number] {
    if (this === other) return [0, 0, 1];
    const n1 = this.hdr.totalCount;
    const n2 = other.hdr.totalCount;
    if (n1 === 0n || n2 === 0n) return [0, 0, 1];
    const [concordant, tied] = NativeHistogram.#concordance(this, other);
    const u = concordant + 0.5 * tied;
    const dn1 = Number(n1);
    const dn2 = Number(n2);
    const mu = (dn1 * dn2) / 2.0;
    const nTotal = dn1 + dn2;
    let tieCorrection = 0.0;
    NativeHistogram.#pairs(this, other, (c1, c2) => {
      const tk = Number(toInt64(c1 + c2));
      if (tk > 1) tieCorrection += fma(tk * tk, tk, -tk);
    });
    const sigmaSq = ((dn1 * dn2) / 12.0) * (nTotal + 1.0 - tieCorrection / (nTotal * (nTotal - 1.0)));
    if (sigmaSq <= 0.0) return [u, 0, 1];
    const z = (u - mu) / Math.sqrt(sigmaSq);
    return [u, z, 2.0 * normalCdf(-Math.abs(z))];
  }

  /** Histogram::CohensD: the mean difference over the pooled sample deviation. */
  cohensD(other: NativeHistogram): number {
    if (this === other) return 0.0;
    const n1 = this.hdr.totalCount;
    const n2 = other.hdr.totalCount;
    if (n1 < 2n || n2 < 2n) return 0.0;
    const mean1 = this.hdr.mean();
    const mean2 = other.hdr.mean();
    const sd1 = this.hdr.stddev();
    const sd2 = other.hdr.stddev();
    const var1 = (sd1 * sd1 * Number(n1)) / Number(n1 - 1n);
    const var2 = (sd2 * sd2 * Number(n2)) / Number(n2 - 1n);
    const pooledSd = Math.sqrt(fma(Number(n1 - 1n), var1, Number(n2 - 1n) * var2) / Number(n1 + n2 - 2n));
    if (pooledSd === 0.0) return 0.0;
    return (mean1 - mean2) / pooledSd;
  }

  /** Histogram::CliffsD: (concordant - discordant) / (n1 n2). */
  cliffsD(other: NativeHistogram): number {
    if (this === other) return 0.0;
    const n1 = this.hdr.totalCount;
    const n2 = other.hdr.totalCount;
    if (n1 === 0n || n2 === 0n) return 0.0;
    const [concordant, tied] = NativeHistogram.#concordance(this, other);
    const discordant = fma(Number(n1), Number(n2), -concordant) - tied;
    return (concordant - discordant) / (Number(n1) * Number(n2));
  }

  /** Histogram::PercentileCI: the order statistics bracketing the percentile by binomial ranks. */
  percentileCI(percentile: number, confidence: number): [bigint, bigint, bigint] {
    const value = this.hdr.valueAtPercentile(percentile);
    const n = this.hdr.totalCount;
    if (n < 2n) return [value, value, value];
    const p = percentile / 100.0;
    const alpha = 1.0 - confidence;
    let lo = 0n;
    let hi = n;
    while (lo < hi) {
      const mid = lo + (hi - lo + 1n) / 2n;
      if (binomialCdf(mid - 1n, n, p) <= alpha / 2.0) lo = mid;
      else hi = mid - 1n;
    }
    const lowerPct = (Number(lo) / Number(n)) * 100.0;
    lo = 0n;
    hi = n;
    while (lo < hi) {
      const mid = lo + (hi - lo) / 2n;
      if (binomialCdf(mid - 1n, n, p) >= 1.0 - alpha / 2.0) hi = mid;
      else lo = mid + 1n;
    }
    const upperPct = (Number(lo) / Number(n)) * 100.0;
    return [value, this.hdr.valueAtPercentile(lowerPct), this.hdr.valueAtPercentile(upperPct)];
  }

  /** Histogram::GetRecordedSnapshotSource and the QrdeJob's snapshot: the cache, or one built now. */
  recordedSnapshot(useCache: boolean): { snapshot: RecordedSnapshot; generation: number; cacheHit: boolean } {
    const generation = this.mutationGeneration;
    if (useCache && this.recordedSnapshotCache !== null)
      return { snapshot: this.recordedSnapshotCache, generation, cacheHit: true };
    if (this.hdr.totalCount === 0n) return { snapshot: EMPTY_SNAPSHOT, generation, cacheHit: false };
    return { snapshot: buildRecordedSnapshot(this.hdr), generation, cacheHit: false };
  }

  /** Histogram::CacheRecordedSnapshot. */
  cacheRecordedSnapshot(generation: number, snapshot: RecordedSnapshot): void {
    if (generation === this.mutationGeneration) this.recordedSnapshotCache = snapshot;
  }

  /** Histogram::Export: the CBOR map of version 2. */
  export(): Uint8Array {
    const h = this.hdr;
    let nonZero = 0;
    for (let i = 0; i < h.countsLen; i++) if (h.counts[i] !== 0n) nonZero++;
    const hasEwma = this.ewmaAlpha > 0;
    const out: number[] = [];
    const uint = (value: bigint | number): void => cborWriteUint(out, CBOR_UINT, BigInt.asUintN(64, BigInt(value)));
    cborWriteUint(out, CBOR_MAP, hasEwma ? 12n : 11n);
    uint(KEY.version);
    uint(EXPORT_VERSION);
    uint(KEY.lowest);
    uint(h.lowestDiscernibleValue);
    uint(KEY.highest);
    uint(h.highestTrackableValue);
    uint(KEY.figures);
    uint(h.significantFigures);
    uint(KEY.totalCount);
    uint(h.totalCount);
    uint(KEY.min);
    uint(h.minValue);
    uint(KEY.max);
    uint(h.maxValue);
    uint(KEY.normOffset);
    uint(h.normalizingIndexOffset);
    uint(KEY.convRatio);
    cborWriteFloat64(out, h.conversionRatio);
    uint(KEY.countsLen);
    uint(h.countsLen);
    uint(KEY.counts);
    cborWriteUint(out, CBOR_ARRAY, BigInt(nonZero) * 2n);
    let prevIndex = 0;
    for (let i = 0; i < h.countsLen; i++) {
      if (h.counts[i] !== 0n) {
        uint(i - prevIndex);
        uint(h.counts[i]!);
        prevIndex = i;
      }
    }
    if (hasEwma) {
      uint(KEY.ewma);
      cborWriteUint(out, CBOR_MAP, 5n);
      uint(EWMA_KEY.alpha);
      cborWriteFloat64(out, this.ewmaAlpha);
      uint(EWMA_KEY.mean);
      cborWriteFloat64(out, this.ewmaMean);
      uint(EWMA_KEY.variance);
      cborWriteFloat64(out, this.ewmaVariance);
      uint(EWMA_KEY.errorRate);
      cborWriteFloat64(out, this.ewmaErrorRate);
      uint(EWMA_KEY.threshold);
      uint(this.threshold);
    }
    return Uint8Array.from(out);
  }

  /** Histogram::Import: null for data it rejects. */
  static import(data: Uint8Array): NativeHistogram | null {
    const cursor: CborCursor = { data, p: 0, end: data.length };
    const mapSize = cborReadArgument(cursor, CBOR_MAP);
    if (mapSize === null) return null;
    let lowest = 1n;
    let highest = INT64_MAX;
    let figures = 3;
    let totalCount = 0n;
    let minValue = INT64_MAX;
    let maxValue = 0n;
    let normOffset = 0;
    let convRatio = 1.0;
    let countsLen = 0;
    let version = STRICT_EXPORT_VERSION;
    let seenKeys = 0;
    let seenEwmaKeys = 0;
    let hasUnknownKeys = false;
    const sparseCounts: [number, bigint][] = [];
    let ewmaAlpha = 0;
    let ewmaMean = 0;
    let ewmaVariance = 0;
    let ewmaErrorRate = 0;
    let threshold = 0n;

    for (let i = 0n; i < mapSize; i++) {
      const key = cborReadArgument(cursor, CBOR_UINT);
      if (key === null) return null;
      if (key > BigInt(KEY.ewma)) {
        if (!cborSkipItem(cursor)) return null;
        hasUnknownKeys = true;
        continue;
      }
      const bit = 1 << Number(key);
      if (seenKeys & bit) return null;
      seenKeys |= bit;
      switch (Number(key)) {
        case KEY.version: {
          const value = cborReadArgument(cursor, CBOR_UINT);
          if (value === null || value < STRICT_EXPORT_VERSION || value > EXPORT_VERSION) return null;
          version = value;
          break;
        }
        case KEY.lowest: {
          const value = cborReadBounded(cursor, INT64_MAX);
          if (value === null) return null;
          lowest = value;
          break;
        }
        case KEY.highest: {
          const value = cborReadBounded(cursor, INT64_MAX);
          if (value === null) return null;
          highest = value;
          break;
        }
        case KEY.figures: {
          const value = cborReadBounded(cursor, INT32_MAX);
          if (value === null) return null;
          figures = Number(value);
          break;
        }
        case KEY.totalCount: {
          const value = cborReadBounded(cursor, INT64_MAX);
          if (value === null) return null;
          totalCount = value;
          break;
        }
        case KEY.min: {
          const value = cborReadBounded(cursor, INT64_MAX);
          if (value === null) return null;
          minValue = value;
          break;
        }
        case KEY.max: {
          const value = cborReadBounded(cursor, INT64_MAX);
          if (value === null) return null;
          maxValue = value;
          break;
        }
        case KEY.normOffset: {
          const value = cborReadBounded(cursor, INT32_MAX);
          if (value === null) return null;
          normOffset = Number(value);
          break;
        }
        case KEY.convRatio: {
          const value = cborReadNumber(cursor);
          if (value === null) return null;
          convRatio = value;
          break;
        }
        case KEY.countsLen: {
          const value = cborReadBounded(cursor, INT32_MAX);
          if (value === null) return null;
          countsLen = Number(value);
          break;
        }
        case KEY.counts: {
          const arrayLength = cborReadArgument(cursor, CBOR_ARRAY);
          if (arrayLength === null || arrayLength % 2n !== 0n) return null;
          if (arrayLength > BigInt(cursor.end - cursor.p)) return null;
          let index = 0n;
          for (let j = 0n; j < arrayLength; j += 2n) {
            const delta = cborReadBounded(cursor, INT32_MAX);
            if (delta === null) return null;
            const count = cborReadBounded(cursor, INT64_MAX);
            if (count === null) return null;
            if (j > 0n && delta === 0n) return null;
            index += delta;
            if (index > INT32_MAX) return null;
            sparseCounts.push([Number(index), count]);
          }
          break;
        }
        case KEY.ewma: {
          const subSize = cborReadArgument(cursor, CBOR_MAP);
          if (subSize === null) return null;
          for (let j = 0n; j < subSize; j++) {
            const subKey = cborReadArgument(cursor, CBOR_UINT);
            if (subKey === null) return null;
            if (subKey > BigInt(EWMA_KEY.threshold)) {
              if (!cborSkipItem(cursor)) return null;
              hasUnknownKeys = true;
              continue;
            }
            const subBit = 1 << Number(subKey);
            if (seenEwmaKeys & subBit) return null;
            seenEwmaKeys |= subBit;
            if (Number(subKey) === EWMA_KEY.threshold) {
              const value = cborReadBounded(cursor, INT64_MAX);
              if (value === null) return null;
              threshold = value;
              continue;
            }
            const value = cborReadNumber(cursor);
            if (value === null) return null;
            if (Number(subKey) === EWMA_KEY.alpha) ewmaAlpha = value;
            else if (Number(subKey) === EWMA_KEY.mean) ewmaMean = value;
            else if (Number(subKey) === EWMA_KEY.variance) ewmaVariance = value;
            else ewmaErrorRate = value;
          }
          break;
        }
      }
    }

    if (version === STRICT_EXPORT_VERSION && hasUnknownKeys) return null;
    // halfLife from alpha = 1 - 2^(-1/halfLife).
    const halfLife = ewmaAlpha > 0 && ewmaAlpha < 1 ? -1.0 / cLog2(1.0 - ewmaAlpha) : 0;
    const histogram = NativeHistogram.create({ lowest, highest, figures, halfLife, threshold });
    if (histogram === null) return null;
    const h = histogram.hdr;
    if (h.countsLen !== countsLen) return null;
    // normalize_index() wraps by at most one counts_len, so the offset must index the counts.
    if (normOffset < 0 || normOffset >= countsLen) return null;
    let observedTotalCount = 0n;
    for (const [index, count] of sparseCounts) {
      if (index < 0 || index >= countsLen) return null;
      if (count > INT64_MAX - observedTotalCount) return null;
      observedTotalCount += count;
      h.counts[index] = count;
    }
    h.normalizingIndexOffset = normOffset;
    h.conversionRatio = convRatio;
    h.resetInternalCounters();
    if (seenKeys & (1 << KEY.totalCount) && totalCount !== h.totalCount) return null;
    if (seenKeys & (1 << KEY.min)) h.minValue = minValue;
    if (seenKeys & (1 << KEY.max)) h.maxValue = maxValue;
    if (ewmaAlpha > 0) {
      histogram.ewmaMean = ewmaMean;
      histogram.ewmaVariance = ewmaVariance;
      histogram.ewmaErrorRate = ewmaErrorRate;
      histogram.ewmaInitialized = true;
    }
    return histogram;
  }
}

// ---------------------------------------------------------------------------------------------
// src/histogram.cc: the binding's HistogramBase (with HistogramImpl's methods) and SlidingWindowHistogram
// ---------------------------------------------------------------------------------------------

/** The constructor argument with which a Histogram wraps native state, as HistogramBase::Create does. */
const kWrap: unique symbol = Symbol("Histogram wrap");

/** The binding's Histogram constructor; `hrtime` is uv_hrtime in nanoseconds. */
export function histogramClass(hrtime: () => bigint) {
  return histogramClasses(hrtime).Histogram;
}

/** THROW_ERR_OUT_OF_RANGE, THROW_ERR_INVALID_ARG_VALUE and THROW_ERR_MEMORY_ALLOCATION_FAILED as histogram.cc words them. */
const outOfRange = (message: string): Error => codedError(RangeError, "ERR_OUT_OF_RANGE", message);
const invalidArgValue = (message: string): Error => codedError(TypeError, "ERR_INVALID_ARG_VALUE", message);
const memoryAllocationFailed = (): Error =>
  codedError(Error, "ERR_MEMORY_ALLOCATION_FAILED", "Failed to allocate memory");

/** HistogramBase::New and SlidingWindowHistogram::New's lowest or highest: an Integer, or a lossless int64 BigInt. */
function histogramBound(value: number | bigint, name: string): bigint {
  if (typeof value === "number") return castInt64(value);
  const { value: int64, lossless } = int64Value(value);
  if (!lossless) throw outOfRange(`options.${name} is out of range`);
  return int64;
}

/** The binding's Histogram and, Node 26, SlidingWindowHistogram constructors over one clock. */
export function histogramClasses(hrtime: () => bigint) {
  let unwrap: (histogram: unknown) => NativeHistogram = () => {
    throw new Error("histogram binding: not initialized");
  };

  /** HistogramBase: a recordable histogram; ELD histograms share HistogramImpl's methods in Node. */
  const Histogram = class Histogram {
    static {
      unwrap = (histogram) => {
        check(typeof histogram === "object" && histogram !== null && #impl in histogram, "args[0] is a Histogram");
        return (histogram as Histogram).#impl;
      };
    }

    readonly #impl: NativeHistogram;

    /** HistogramBase::New: (lowest, highest, figures[, halfLife[, threshold]]). */
    constructor(...args: unknown[]) {
      if (args[0] === kWrap) {
        this.#impl = args[1] as NativeHistogram;
        return;
      }
      const [lowest, highest, figures, halfLife, threshold] = args;
      check(isNumberOrBigInt(lowest), "args[0]->IsNumber() || args[0]->IsBigInt()");
      check(isNumberOrBigInt(highest), "args[1]->IsNumber() || args[1]->IsBigInt()");
      check(isUint32(figures), "args[2]->IsUint32()");
      const options: HistogramOptions = {
        lowest: histogramBound(lowest, "lowest"),
        highest: histogramBound(highest, "highest"),
        figures: figures | 0,
        halfLife: args.length > 3 && typeof halfLife === "number" ? halfLife : 0,
        threshold: args.length > 4 && typeof threshold === "number" ? castInt64(threshold) : 0n
      };
      const histogram = NativeHistogram.create(options);
      if (histogram === null) throw invalidArgValue("Invalid histogram options");
      this.#impl = histogram;
    }

    /** HistogramImpl::DoImport: a recordable histogram from Export()'s bytes. */
    static import(data: unknown): Histogram {
      if (!isTypedArray(data, "Uint8Array"))
        throw codedError(TypeError, "ERR_INVALID_ARG_TYPE", "data must be a Uint8Array");
      const view = data as Uint8Array;
      const histogram = NativeHistogram.import(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
      if (histogram === null) throw invalidArgValue("Invalid histogram export data");
      return new Histogram(kWrap, histogram);
    }

    /** HistogramBase::Record: a BigInt must convert losslessly; negative values are out of range. */
    record(value: unknown): void {
      check(isNumberOrBigInt(value), "!args[0]->IsNumber() implies args[0]->IsBigInt()");
      const int64 = recordedInt64(value);
      if (!int64.lossless || int64.value < 0n) throw outOfRange("value is out of range");
      this.#impl.record(int64.value);
    }

    /** HistogramBase::RecordDelta. */
    recordDelta(): void {
      this.#impl.recordDelta(hrtime());
    }

    /** HistogramBase::RecordCorrected: also records the values a stalled recorder missed every `expectedInterval`. */
    recordCorrected(value: unknown, expectedInterval: unknown): void {
      check(isNumberOrBigInt(value), "!args[0]->IsNumber() implies args[0]->IsBigInt()");
      check(isNumberOrBigInt(expectedInterval), "!args[1]->IsNumber() implies args[1]->IsBigInt()");
      const int64 = recordedInt64(value);
      if (!int64.lossless || int64.value < 0n) throw outOfRange("value is out of range");
      const interval = recordedInt64(expectedInterval);
      if (!interval.lossless || interval.value < 1n) throw outOfRange("expected_interval is out of range");
      this.#impl.recordCorrected(int64.value, interval.value);
    }

    /** HistogramBase::Add: another recordable histogram's values; returns the count dropped. */
    add(other: unknown): number {
      return this.#impl.add(unwrap(other));
    }

    /** HistogramBase::Subtract: returns the count that would have gone below zero. */
    subtract(other: unknown): number {
      return this.#impl.subtract(unwrap(other));
    }

    /** HistogramImpl::GetCount and GetCountBigInt: the HDR total count. */
    count(): number {
      return Number(BigInt.asUintN(64, this.#impl.hdr.totalCount));
    }
    countBigInt(): bigint {
      return BigInt.asUintN(64, this.#impl.hdr.totalCount);
    }
    /** HistogramImpl::GetMin and GetMinBigInt. */
    min(): number {
      return Number(this.#impl.min());
    }
    minBigInt(): bigint {
      return this.#impl.min();
    }
    /** HistogramImpl::GetMax and GetMaxBigInt. */
    max(): number {
      return Number(this.#impl.hdr.max());
    }
    maxBigInt(): bigint {
      return this.#impl.hdr.max();
    }
    /** HistogramImpl::GetMean and GetStddev. */
    mean(): number {
      return this.#impl.mean();
    }
    stddev(): number {
      return this.#impl.stddev();
    }
    /** HistogramImpl::GetExceeds and GetExceedsBigInt. */
    exceeds(): number {
      return Number(this.#impl.exceeds);
    }
    exceedsBigInt(): bigint {
      return toInt64(this.#impl.exceeds);
    }

    /** HistogramImpl::GetPercentile and GetPercentileBigInt: CHECKs 0 < percentile <= 100. */
    percentile(percentile: unknown): number {
      check(typeof percentile === "number", "args[0]->IsNumber()");
      return Number(this.#impl.percentile(percentile));
    }
    percentileBigInt(percentile: unknown): bigint {
      check(typeof percentile === "number", "args[0]->IsNumber()");
      return this.#impl.percentile(percentile);
    }

    /** HistogramImpl::GetPercentiles and GetPercentilesBigInt: the percentile iteration, into the map. */
    percentiles(map: unknown): void {
      check(isMap(map), "args[0]->IsMap()");
      const entries: [number, bigint][] = [];
      this.#impl.percentiles((key, value) => entries.push([key, value]));
      for (const [key, value] of entries) setEntry(map, key, Number(value));
    }
    percentilesBigInt(map: unknown): void {
      check(isMap(map), "args[0]->IsMap()");
      const entries: [number, bigint][] = [];
      this.#impl.percentiles((key, value) => entries.push([key, value]));
      for (const [key, value] of entries) setEntry(map, key, value);
    }

    /** HistogramImpl::GetSkewness and GetKurtosis. */
    skewness(): number {
      return this.#impl.skewness();
    }
    kurtosis(): number {
      return this.#impl.kurtosis();
    }

    /** HistogramImpl::GetCdf: the fraction of values at or below `value`'s bucket. */
    cdf(value: unknown): number {
      check(typeof value === "number", "args[0]->IsNumber()");
      return this.#impl.cdf(castInt64(value));
    }

    /** HistogramImpl::GetCountAt: hdr_count_at_value. */
    countAt(value: unknown): number {
      check(typeof value === "number", "args[0]->IsNumber()");
      return Number(this.#impl.hdr.countAtValue(castInt64(value)));
    }

    /** HistogramImpl::GetKsTest. */
    ksTest(other: unknown): number {
      return this.#impl.ksTest(unwrap(other));
    }

    /** HistogramImpl::GetPercentilesAt: hdr_value_at_percentiles for the (ascending) Float64Array, into the map. */
    percentilesAt(map: unknown, input: unknown): void {
      check(isMap(map), "args[0]->IsMap()");
      check(isTypedArray(input, "Float64Array"), "args[1]->IsFloat64Array()");
      const percentiles = float64Elements(input);
      const values = this.#impl.hdr.valueAtPercentiles(percentiles);
      percentiles.forEach((percentile, i) => setEntry(map, percentile, Number(values[i]!)));
    }

    /** HistogramImpl::GetLinearBuckets: hdr_iter_linear_init's (value, count added) steps, into the map. */
    linearBuckets(stepSize: unknown, map: unknown): void {
      check(typeof stepSize === "number", "args[0]->IsNumber()");
      check(isMap(map), "args[1]->IsMap()");
      const entries: [bigint, bigint][] = [];
      const iter = HdrIter.linear(this.#impl.hdr, castInt64(stepSize));
      while (iter.nextLinear()) entries.push([iter.value, iter.countAddedInThisIterationStep]);
      for (const [value, count] of entries) setEntry(map, Number(value), Number(count));
    }

    /** HistogramImpl::GetLogBuckets: hdr_iter_log_init's (value, count added) steps, into the map. */
    logBuckets(firstBucket: unknown, logBase: unknown, map: unknown): void {
      check(typeof firstBucket === "number", "args[0]->IsNumber()");
      check(typeof logBase === "number", "args[1]->IsNumber()");
      check(isMap(map), "args[2]->IsMap()");
      const entries: [bigint, bigint][] = [];
      const iter = HdrIter.log(this.#impl.hdr, castInt64(firstBucket), logBase);
      while (iter.nextLog()) entries.push([iter.value, iter.countAddedInThisIterationStep]);
      for (const [value, count] of entries) setEntry(map, Number(value), Number(count));
    }

    /** HistogramImpl::GetMeanCI: [mean, lower, upper]. */
    meanCI(confidence: unknown): number[] {
      check(typeof confidence === "number", "args[0]->IsNumber()");
      return this.#impl.meanCI(confidence);
    }

    /** HistogramImpl::GetWelchTest: [t, degrees of freedom, p, ci lower, ci upper]. */
    welchTest(other: unknown, confidence: unknown): number[] {
      const native = unwrap(other);
      check(typeof confidence === "number", "args[1]->IsNumber()");
      return this.#impl.welchTest(native, confidence);
    }

    /** HistogramImpl::GetMannWhitneyTest: [U, z, p]. */
    mannWhitneyTest(other: unknown): number[] {
      return this.#impl.mannWhitneyTest(unwrap(other));
    }

    /** HistogramImpl::GetCohensD and GetCliffsD. */
    cohensD(other: unknown): number {
      return this.#impl.cohensD(unwrap(other));
    }
    cliffsD(other: unknown): number {
      return this.#impl.cliffsD(unwrap(other));
    }

    /** HistogramImpl::GetPercentileCI: [value, lower, upper] as numbers. */
    percentileCI(percentile: unknown, confidence: unknown): number[] {
      check(typeof percentile === "number", "args[0]->IsNumber()");
      check(typeof confidence === "number", "args[1]->IsNumber()");
      return this.#impl.percentileCI(percentile, confidence).map(Number);
    }

    /**
     * HistogramImpl::GetQrde: a promise of the QRDE over the recorded buckets at the probabilities.
     * Node computes it on the thread pool; here it is computed now and the promise is already resolved.
     */
    qrde(input: unknown, dequantization: unknown, cacheSnapshot: unknown): Promise<object> {
      check(isTypedArray(input, "Float64Array"), "args[0]->IsFloat64Array()");
      check(isUint32(dequantization), "args[1]->IsUint32()");
      check(typeof cacheSnapshot === "boolean", "args[2]->IsBoolean()");
      const probabilities = float64Elements(input);
      check(probabilities.length >= 2, "input->Length() >= 2");
      check(probabilities.length <= 1001, "input->Length() <= 1001");
      check(dequantization <= QRDE_ALL, "dequantization <= kAll");
      const impl = this.#impl;
      const source = impl.recordedSnapshot(cacheSnapshot);
      if (cacheSnapshot && !source.cacheHit) impl.cacheRecordedSnapshot(source.generation, source.snapshot);
      const result = calculateQrde(source.snapshot, probabilities, dequantization);
      const value = Object.create(null) as Record<string, unknown>;
      value.probabilities = Float64Array.from(probabilities);
      value.quantiles = Float64Array.from(result.quantiles);
      value.densities = Float64Array.from(result.densities);
      value.count = source.snapshot.totalCount;
      value.bucketCount = source.snapshot.buckets.length;
      value.corrections = result.corrections;
      value.dequantize = QRDE_MODE_NAMES[dequantization];
      return Promise.resolve(value);
    }

    /** HistogramImpl::GetEwmaMean, GetEwmaStddev and GetEwmaErrorRate: 0 until a value is recorded with EWMA on. */
    ewmaMean(): number {
      return this.#impl.ewmaInitialized ? this.#impl.ewmaMean : 0;
    }
    ewmaStddev(): number {
      return this.#impl.ewmaInitialized ? Math.sqrt(this.#impl.ewmaVariance) : 0;
    }
    ewmaErrorRate(): number {
      return this.#impl.ewmaInitialized ? this.#impl.ewmaErrorRate : 0;
    }

    /** HistogramImpl::DoExport: Histogram::Export's CBOR bytes. */
    export(): Uint8Array {
      return this.#impl.export();
    }

    /** HistogramImpl::DoSnapshot: an independent recordable copy (Histogram::Clone). */
    snapshot(): Histogram {
      return new Histogram(kWrap, this.#impl.clone());
    }

    /** HistogramImpl::DoDiff: the values recorded since `other`, an earlier snapshot, was taken. */
    diff(other: unknown): Histogram {
      const result = this.#impl.diff(unwrap(other));
      switch (result) {
        case "incompatible":
          throw invalidArgValue("other must have the same configuration as the histogram");
        case "reset":
          throw codedError(Error, "ERR_INVALID_STATE", "Values were removed from the histogram after other was taken");
        case "not-earlier":
          throw invalidArgValue("other contains values that are not in the histogram");
      }
      return new Histogram(kWrap, result);
    }

    /** HistogramImpl::GetResetCount: how often reset() or subtract() removed values. */
    resetCount(): number {
      return this.#impl.resetCount;
    }

    /** HistogramImpl::DoReset. */
    reset(): void {
      this.#impl.reset();
    }
  };

  const NO_GENERATION = UINT64_MAX;

  /**
   * src/histogram.cc SlidingWindowHistogram (Node 26): `chunks` histograms in a ring, each one
   * generation; a generation is `rotateAt` records, or with `timeBased` `rotateAt` nanoseconds since
   * the window began. snapshot() adds up the chunks of the last `chunks` generations into a new Histogram.
   */
  class SlidingWindowHistogram {
    readonly #options: HistogramOptions;
    readonly #chunks: (NativeHistogram | null)[];
    readonly #generations: bigint[];
    #spare: NativeHistogram | null;
    readonly #timeBased: boolean;
    readonly #rotateAt: bigint;
    #origin: bigint;
    #currentGeneration = 0n;
    #recordsInCurrentChunk = 0n;
    #hasCountRecords = false;

    /** SlidingWindowHistogram::New: (lowest, highest, figures, chunks, timeBased, rotateAt). */
    constructor(
      lowest: unknown,
      highest: unknown,
      figures: unknown,
      chunks: unknown,
      timeBased: unknown,
      rotateAt: unknown
    ) {
      check(isNumberOrBigInt(lowest), "!args[0]->IsNumber() implies args[0]->IsBigInt()");
      check(isNumberOrBigInt(highest), "!args[1]->IsNumber() implies args[1]->IsBigInt()");
      check(isUint32(figures), "args[2]->IsUint32()");
      check(isUint32(chunks), "args[3]->IsUint32()");
      check(typeof timeBased === "boolean", "args[4]->IsBoolean()");
      check(typeof rotateAt === "bigint", "args[5]->IsBigInt()");
      const low = histogramBound(lowest, "lowest");
      const high = histogramBound(highest, "highest");
      if (chunks === 0) throw outOfRange("options.chunks is out of range");
      if (BigInt.asUintN(64, rotateAt) !== rotateAt || rotateAt === 0n)
        throw outOfRange("rotation interval is out of range");
      this.#options = { lowest: low, highest: high, figures: figures | 0 };
      this.#spare = NativeHistogram.create(this.#options);
      if (this.#spare === null) throw invalidArgValue("Invalid histogram options");
      this.#chunks = new Array<NativeHistogram | null>(chunks).fill(null);
      this.#generations = new Array<bigint>(chunks).fill(NO_GENERATION);
      this.#timeBased = timeBased;
      this.#rotateAt = rotateAt;
      this.#origin = hrtime();
    }

    /** SlidingWindowHistogram::CurrentTimeGeneration. */
    #currentTimeGeneration(): bigint {
      const now = hrtime();
      check(now >= this.#origin, "now >= origin_");
      return (now - this.#origin) / this.#rotateAt;
    }

    /** SlidingWindowHistogram::GetChunk: the generation's chunk, reset or taken from the spare when it is new. */
    #chunk(generation: bigint): NativeHistogram | null {
      const index = Number(generation % BigInt(this.#chunks.length));
      if (this.#generations[index] === generation) {
        const chunk = this.#chunks[index]!;
        check(chunk !== null, "chunks_[index]");
        return chunk;
      }
      const existing = this.#chunks[index]!;
      if (existing !== null) existing.reset();
      else if (this.#spare !== null) {
        this.#chunks[index] = this.#spare;
        this.#spare = null;
      } else {
        const created = NativeHistogram.create(this.#options);
        if (created === null) return null;
        this.#chunks[index] = created;
      }
      this.#generations[index] = generation;
      return this.#chunks[index]!;
    }

    /** SlidingWindowHistogram::RecordValue. */
    #recordValue(value: bigint): boolean {
      let generation: bigint;
      if (this.#timeBased) generation = this.#currentTimeGeneration();
      else if (this.#recordsInCurrentChunk === this.#rotateAt) {
        check(this.#currentGeneration < NO_GENERATION - 1n, "current_generation_ < kNoGeneration - 1");
        generation = this.#currentGeneration + 1n;
      } else generation = this.#currentGeneration;
      const chunk = this.#chunk(generation);
      if (chunk === null) return false;
      chunk.record(value);
      if (!this.#timeBased) {
        if (generation !== this.#currentGeneration) {
          this.#currentGeneration = generation;
          this.#recordsInCurrentChunk = 0n;
        }
        this.#recordsInCurrentChunk++;
        this.#hasCountRecords = true;
      }
      return true;
    }

    /** SlidingWindowHistogram::Record. */
    record(value: unknown): void {
      check(isNumberOrBigInt(value), "!args[0]->IsNumber() implies args[0]->IsBigInt()");
      const int64 = recordedInt64(value);
      if (!int64.lossless || int64.value < 0n) throw outOfRange("value is out of range");
      if (!this.#recordValue(int64.value)) throw memoryAllocationFailed();
    }

    /** SlidingWindowHistogram::Snapshot over CreateSnapshot: the window's chunks added into a new Histogram. */
    snapshot(): InstanceType<typeof Histogram> {
      const snapshot = NativeHistogram.create(this.#options)!;
      const current = this.#timeBased
        ? this.#currentTimeGeneration()
        : this.#hasCountRecords
          ? this.#currentGeneration
          : null;
      if (current !== null) {
        const length = BigInt(this.#chunks.length);
        this.#chunks.forEach((chunk, i) => {
          const generation = this.#generations[i]!;
          if (generation === NO_GENERATION || generation > current || current - generation >= length) return;
          check(chunk !== null, "chunks_[i]");
          check(snapshot.add(chunk) === 0, "snapshot->Add(*chunks_[i]) == 0");
        });
      }
      return new Histogram(kWrap, snapshot);
    }

    /** SlidingWindowHistogram::Reset over ResetWindow: the chunks stay, their generations are forgotten. */
    reset(): void {
      this.#generations.fill(NO_GENERATION);
      this.#origin = hrtime();
      this.#currentGeneration = 0n;
      this.#recordsInCurrentChunk = 0n;
      this.#hasCountRecords = false;
    }
  }

  return { Histogram, SlidingWindowHistogram };
}
