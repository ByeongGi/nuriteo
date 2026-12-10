import type { Case } from "../cases.ts";
import { digestCases } from "./u-md5sum.ts";

export const CASES: readonly Case[] = digestCases("sha1sum", "0".repeat(40));
