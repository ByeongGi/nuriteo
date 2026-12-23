import type { Case } from "../cases.ts";
import { digestCases } from "./u-md5sum.ts";

/** Inputs whose lengths straddle the 64-byte block and the 56-byte padding limit. */
const SIZES = [55, 56, 63, 64, 65, 119, 120, 1000];

export const CASES: readonly Case[] = [
  ...digestCases("sha256sum", "0".repeat(64)),
  ...SIZES.map((size) => ({
    name: `size-${size}`,
    script: "sha256sum; md5sum - ; sha1sum",
    stdin: "abcdefghij".repeat(100).slice(0, size)
  }))
];
