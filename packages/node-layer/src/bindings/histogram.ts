// internalBinding('performance').Histogram: src/histogram.cc over deps/histogram's hdr_histogram.c.
// Values live in the int64 domain as bigint; bucket and index arithmetic is int32 as number.
import { codedError } from "./errors.ts";

const INT64_MAX = (1n << 63n) - 1n;
const toInt64 = (value: bigint): bigint => BigInt.asIntN(64, value);

function clz64(value: bigint): number {
  const high = Number(value >> 32n);
  return high !== 0 ? Math.clz32(high) : 32 + Math.clz32(Number(value & 0xffffffffn));
}

type BucketConfig = {
  readonly highestTrackableValue: bigint;
  readonly unitMagnitude: number;
  readonly subBucketHalfCountMagnitude: number;
  readonly subBucketCount: number;
  readonly subBucketHalfCount: number;
  readonly subBucketMask: bigint;
  readonly countsLen: number;
};

/** hdr_calculate_bucket_config; null where it returns EINVAL. */
function bucketConfig(lowest: bigint, highest: bigint, figures: number): BucketConfig | null {
  if (lowest < 1n || figures < 1 || figures > 5 || lowest * 2n > highest) return null;
  const largestValueWithSingleUnitResolution = 2 * 10 ** figures;
  const subBucketCountMagnitude = Math.ceil(Math.log(largestValueWithSingleUnitResolution) / Math.log(2));
  const subBucketHalfCountMagnitude = Math.max(subBucketCountMagnitude, 1) - 1;
  const unitMagnitude = Math.trunc(Math.log(Number(lowest)) / Math.log(2));
  const subBucketCount = 2 ** (subBucketHalfCountMagnitude + 1);
  if (unitMagnitude + subBucketHalfCountMagnitude > 61) return null;
  let smallestUntrackableValue = BigInt(subBucketCount) << BigInt(unitMagnitude);
  let bucketCount = 1;
  while (smallestUntrackableValue <= highest) {
    if (smallestUntrackableValue > INT64_MAX / 2n) {
      bucketCount++;
      break;
    }
    smallestUntrackableValue <<= 1n;
    bucketCount++;
  }
  return {
    highestTrackableValue: highest,
    unitMagnitude,
    subBucketHalfCountMagnitude,
    subBucketCount,
    subBucketHalfCount: subBucketCount / 2,
    subBucketMask: BigInt(subBucketCount - 1) << BigInt(unitMagnitude),
    countsLen: (bucketCount + 1) * (subBucketCount / 2)
  };
}

/** struct hdr_histogram with the operations Node's Histogram calls. normalizing_index_offset is always 0 here. */
class HdrHistogram {
  readonly cfg: BucketConfig;
  readonly counts: BigInt64Array;
  totalCount = 0n;
  minValue = INT64_MAX;
  maxValue = 0n;

  constructor(cfg: BucketConfig) {
    this.cfg = cfg;
    this.counts = new BigInt64Array(cfg.countsLen);
  }

  bucketIndex(value: bigint): number {
    const pow2ceiling = 64 - clz64(value | this.cfg.subBucketMask);
    return pow2ceiling - this.cfg.unitMagnitude - (this.cfg.subBucketHalfCountMagnitude + 1);
  }

  subBucketIndex(value: bigint, bucketIndex: number): number {
    return Number(value >> BigInt(bucketIndex + this.cfg.unitMagnitude));
  }

  countsIndexFor(value: bigint): number {
    const bucketIndex = this.bucketIndex(value);
    const subBucketIndex = this.subBucketIndex(value, bucketIndex);
    return ((bucketIndex + 1) << this.cfg.subBucketHalfCountMagnitude) + (subBucketIndex - this.cfg.subBucketHalfCount);
  }

  valueAtIndex(index: number): bigint {
    let bucketIndex = (index >> this.cfg.subBucketHalfCountMagnitude) - 1;
    let subBucketIndex = (index & (this.cfg.subBucketHalfCount - 1)) + this.cfg.subBucketHalfCount;
    if (bucketIndex < 0) {
      subBucketIndex -= this.cfg.subBucketHalfCount;
      bucketIndex = 0;
    }
    return BigInt(subBucketIndex) << BigInt(bucketIndex + this.cfg.unitMagnitude);
  }

  sizeOfEquivalentValueRange(value: bigint): bigint {
    const bucketIndex = this.bucketIndex(value);
    const adjustedBucket = this.subBucketIndex(value, bucketIndex) >= this.cfg.subBucketCount ? bucketIndex + 1 : bucketIndex;
    return 1n << BigInt(this.cfg.unitMagnitude + adjustedBucket);
  }

  lowestEquivalentValue(value: bigint): bigint {
    const bucketIndex = this.bucketIndex(value);
    return BigInt(this.subBucketIndex(value, bucketIndex)) << BigInt(bucketIndex + this.cfg.unitMagnitude);
  }

  highestEquivalentValue(value: bigint): bigint {
    return this.lowestEquivalentValue(value) + this.sizeOfEquivalentValueRange(value) - 1n;
  }

  medianEquivalentValue(value: bigint): bigint {
    return this.lowestEquivalentValue(value) + (this.sizeOfEquivalentValueRange(value) >> 1n);
  }

  reset(): void {
    this.totalCount = 0n;
    this.minValue = INT64_MAX;
    this.maxValue = 0n;
    this.counts.fill(0n);
  }

  recordValues(value: bigint, count: bigint): boolean {
    if (value < 0n || this.cfg.highestTrackableValue < value) return false;
    const index = this.countsIndexFor(value);
    if (index < 0 || this.cfg.countsLen <= index) return false;
    this.counts[index] = toInt64(this.counts[index]! + count);
    this.totalCount = toInt64(this.totalCount + count);
    if (value < this.minValue && value !== 0n) this.minValue = value;
    if (value > this.maxValue) this.maxValue = value;
    return true;
  }

  /** hdr_add over a recorded-values iteration of `from`; returns the dropped count. */
  add(from: HdrHistogram): bigint {
    let dropped = 0n;
    let cumulative = 0n;
    for (let index = 0; cumulative < from.totalCount && index < from.cfg.countsLen; index++) {
      const count = from.counts[index]!;
      cumulative += count;
      if (count !== 0n && !this.recordValues(from.valueAtIndex(index), count)) dropped += count;
    }
    return dropped;
  }

  max(): bigint {
    return this.maxValue === 0n ? 0n : this.highestEquivalentValue(this.maxValue);
  }

  min(): bigint {
    if (this.counts[0]! > 0n) return 0n;
    return this.minValue === INT64_MAX ? INT64_MAX : this.lowestEquivalentValue(this.minValue);
  }

  valueAtPercentile(percentile: number): bigint {
    const requested = percentile < 100 ? percentile : 100;
    let countAtPercentile = BigInt(Math.trunc((requested / 100) * Number(this.totalCount) + 0.5));
    if (countAtPercentile < 1n) countAtPercentile = 1n;
    let valueFromIndex = 0n;
    let countToIndex = 0n;
    for (let index = 0; index < this.cfg.countsLen; index++) {
      countToIndex += this.counts[index]!;
      if (countToIndex >= countAtPercentile) {
        valueFromIndex = this.valueAtIndex(index);
        break;
      }
    }
    return percentile === 0 ? this.lowestEquivalentValue(valueFromIndex) : this.highestEquivalentValue(valueFromIndex);
  }

  mean(): number {
    let total = 0n;
    let count = 0n;
    for (let index = 0; index < this.cfg.countsLen && count < this.totalCount; index++) {
      const atIndex = this.counts[index]!;
      if (atIndex !== 0n) {
        count += atIndex;
        total = toInt64(total + toInt64(atIndex * this.medianEquivalentValue(this.valueAtIndex(index))));
      }
    }
    return Number(total) / Number(this.totalCount);
  }

  stddev(): number {
    const mean = this.mean();
    let geometricDevTotal = 0;
    for (let index = 0; index < this.cfg.countsLen; index++) {
      const atIndex = this.counts[index]!;
      if (atIndex !== 0n) {
        const dev = Number(this.medianEquivalentValue(this.valueAtIndex(index))) - mean;
        geometricDevTotal += dev * dev * Number(atIndex);
      }
    }
    return Math.sqrt(geometricDevTotal / Number(this.totalCount));
  }

  /** hdr_iter_percentile_init(h, 1) driven by hdr_iter_next, yielding (percentile, iter.value) as histogram-inl.h does. */
  percentiles(emit: (percentile: number, value: bigint) => void): void {
    const ticksPerHalfDistance = 1;
    const totalCount = this.totalCount;
    let countsIndex = -1;
    let count = 0n;
    let cumulative = 0n;
    let value = 0n;
    let seenLastValue = false;
    let percentileToIterateTo = 0;
    let percentile = 0;
    const basicNext = (): boolean => {
      if (cumulative >= totalCount || countsIndex >= this.cfg.countsLen) return false;
      countsIndex++;
      if (countsIndex < this.cfg.countsLen) {
        count = this.counts[countsIndex]!;
        cumulative += count;
        value = this.valueAtIndex(countsIndex);
      }
      return true;
    };
    const next = (): boolean => {
      if (cumulative >= totalCount) {
        if (seenLastValue) return false;
        seenLastValue = true;
        percentile = 100;
        return true;
      }
      if (countsIndex === -1 && !basicNext()) return false;
      do {
        const currentPercentile = (100 * Number(cumulative)) / Number(totalCount);
        if (count !== 0n && percentileToIterateTo <= currentPercentile) {
          percentile = percentileToIterateTo;
          const temp = Math.trunc(Math.log(100 / (100 - percentileToIterateTo)) / Math.log(2)) + 1;
          const halfDistance = Math.trunc(2 ** temp);
          percentileToIterateTo += 100 / (ticksPerHalfDistance * halfDistance);
          return true;
        }
      } while (basicNext());
      return true;
    };
    while (next()) emit(percentile, value);
  }
}

const toInt64Arg = (value: number | bigint): bigint => (typeof value === "bigint" ? toInt64(value) : BigInt(Math.trunc(value)));

/** The binding's Histogram constructor; `hrtime` is uv_hrtime in nanoseconds. */
export function histogramClass(hrtime: () => bigint) {
  return class Histogram {
    #hdr: HdrHistogram;
    #count = 0n;
    #exceeds = 0n;
    #prev = 0n;

    constructor(lowest: number | bigint, highest: number | bigint, figures: number) {
      const cfg = bucketConfig(toInt64Arg(lowest), toInt64Arg(highest), figures);
      if (cfg === null) throw codedError(RangeError, "ERR_OUT_OF_RANGE", `hdr_init rejects lowest ${lowest}, highest ${highest}, figures ${figures}`);
      this.#hdr = new HdrHistogram(cfg);
    }

    #recordValue(value: bigint): void {
      if (this.#hdr.recordValues(value, 1n)) this.#count++;
      else this.#exceeds++;
    }

    record(value: number | bigint): void {
      const int64 = toInt64Arg(value);
      if ((typeof value === "bigint" && int64 !== value) || int64 < 1n) throw codedError(RangeError, "ERR_OUT_OF_RANGE", "value is out of range");
      this.#recordValue(int64);
    }

    recordDelta(): void {
      const time = hrtime();
      if (this.#prev > 0n) this.#recordValue(toInt64(time - this.#prev));
      this.#prev = time;
    }

    add(other: Histogram): number {
      if (!(#hdr in other)) throw new TypeError("Histogram.add expects a Histogram handle");
      this.#count += other.#count;
      this.#exceeds += other.#exceeds;
      if (other.#prev > this.#prev) this.#prev = other.#prev;
      return Number(this.#hdr.add(other.#hdr));
    }

    reset(): void {
      this.#hdr.reset();
      this.#count = 0n;
      this.#exceeds = 0n;
      this.#prev = 0n;
    }

    count(): number {
      return Number(this.#count);
    }
    countBigInt(): bigint {
      return this.#count;
    }
    min(): number {
      return Number(this.#hdr.min());
    }
    minBigInt(): bigint {
      return this.#hdr.min();
    }
    max(): number {
      return Number(this.#hdr.max());
    }
    maxBigInt(): bigint {
      return this.#hdr.max();
    }
    mean(): number {
      return this.#hdr.mean();
    }
    stddev(): number {
      return this.#hdr.stddev();
    }
    exceeds(): number {
      return Number(this.#exceeds);
    }
    exceedsBigInt(): bigint {
      return this.#exceeds;
    }
    percentile(percentile: number): number {
      return Number(this.#hdr.valueAtPercentile(percentile));
    }
    percentileBigInt(percentile: number): bigint {
      return this.#hdr.valueAtPercentile(percentile);
    }

    percentiles(map: Map<number, number>): void {
      this.#hdr.percentiles((key, value) => map.set(key, Number(value)));
    }

    percentilesBigInt(map: Map<number, bigint>): void {
      this.#hdr.percentiles((key, value) => map.set(key, value));
    }
  };
}
