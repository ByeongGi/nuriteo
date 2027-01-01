/**
 * An Alpine package repository made of pinned packages: the packages are Alpine's own, signed by
 * Alpine, and the index over them is made here and signed with a key of this run, as the operator
 * of a private repository does it. Alpine's own index changes with every update of a package, so a
 * test cannot pin it.
 */
import { createHash, createPublicKey, createSign, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gzipSync, inflateRawSync } from "node:zlib";

/** The end of the gzip member that starts at `from`, and what it holds. */
function member(bytes: Buffer, from: number): { readonly end: number; readonly data: Buffer } {
  if (bytes[from] !== 0x1f || bytes[from + 1] !== 0x8b) throw new Error("an apk's part is no gzip member");
  const flags = bytes[from + 3] ?? 0;
  let at = from + 10;
  if ((flags & 4) !== 0) at += 2 + bytes.readUInt16LE(at);
  for (const flag of [8, 16]) if ((flags & flag) !== 0) at = bytes.indexOf(0, at) + 1;
  if ((flags & 2) !== 0) at += 2;
  const { buffer, engine } = inflateRawSync(bytes.subarray(at), { info: true }) as unknown as {
    readonly buffer: Buffer;
    readonly engine: { readonly bytesWritten: number };
  };
  return { end: at + engine.bytesWritten + 8, data: buffer };
}

/** The content of `name` in a tar. */
function tarFile(tar: Buffer, name: string): string {
  for (let at = 0; at + 512 <= tar.byteLength;) {
    const size = Number.parseInt(tar.toString("latin1", at + 124, at + 135), 8) || 0;
    if (tar.toString("utf8", at, tar.indexOf(0, at)) === name) return tar.toString("utf8", at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error(`no ${name} in the archive`);
}

/** One file as a tar entry, without the blocks of zeros that end an archive. */
function tarEntry(name: string, content: Buffer): Buffer {
  const header = Buffer.alloc(512);
  const put = (text: string, at: number): void => void header.write(text, at, "latin1");
  put(name, 0);
  put("0000644\0", 100);
  put("0000000\0", 108);
  put("0000000\0", 116);
  put(`${content.byteLength.toString(8).padStart(11, "0")}\0`, 124);
  put("00000000000\0", 136);
  put("        0", 148);
  put("ustar\x0000", 257);
  const sum = header.reduce((total, byte) => total + byte, 0);
  put(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return Buffer.concat([header, content, Buffer.alloc((512 - (content.byteLength % 512)) % 512)]);
}

/** `.PKGINFO`'s keys and the letters an index has for them. */
const FIELDS: readonly (readonly [key: string, letter: string])[] = [
  ["pkgname", "P"],
  ["pkgver", "V"],
  ["size", "I"],
  ["pkgdesc", "T"],
  ["url", "U"],
  ["license", "L"],
  ["origin", "o"],
  ["builddate", "t"],
  ["commit", "c"],
  ["depend", "D"],
  ["provides", "p"]
];

/** A package's entry in the index, with the checksum of its control part that `apk` checks a download against. */
function indexEntry(apk: Buffer, arch: string): string {
  const signature = member(apk, 0);
  const control = member(apk, signature.end);
  const checksum = createHash("sha1").update(apk.subarray(signature.end, control.end)).digest("base64");
  const info = new Map<string, string[]>();
  for (const line of tarFile(control.data, ".PKGINFO").split("\n")) {
    const [key = "", value] = line.split(" = ");
    if (!key.startsWith("#") && value !== undefined) info.set(key, [...(info.get(key) ?? []), value]);
  }
  const lines = FIELDS.flatMap(([key, letter]) => {
    const values = info.get(key);
    return values === undefined ? [] : [`${letter}:${values.join(" ")}`];
  });
  // A package for any architecture has the repository's here, as in Alpine's index: its path has it.
  return [`C:Q1${checksum}`, `A:${arch}`, `S:${apk.byteLength}`, ...lines].join("\n");
}

/** The package with one byte of its first file changed: a sound archive that is not what Alpine signed. */
export function forgedApk(apk: Buffer): Buffer {
  const control = member(apk, member(apk, 0).end).end;
  const { data } = member(apk, control);
  const changed = Buffer.from(data);
  const elf = changed.indexOf(Buffer.from("\x7fELF", "latin1"));
  if (elf < 0) throw new Error("the package has no program to change");
  // Past the program's header, so that it would still start.
  changed[elf + 4096] = (changed[elf + 4096] ?? 0) ^ 1;
  return Buffer.concat([apk.subarray(0, control), gzipSync(changed)]);
}

export type Mirror = {
  /** What the repository serves, by path below its address. */
  readonly files: ReadonlyMap<string, Buffer>;
  /** The public key that signed the index, for the guest's /etc/apk/keys. */
  readonly key: { readonly name: string; readonly pem: string };
};

/** A repository of the packages at `apks`, for `arch`. */
export function alpineMirror(apks: readonly string[], arch: string): Mirror {
  const packages = apks.map((file) => ({ file, bytes: fs.readFileSync(file) }));
  const index = packages.map(({ bytes }) => indexEntry(bytes, arch)).join("\n\n");
  const archive = gzipSync(Buffer.concat([tarEntry("APKINDEX", Buffer.from(`${index}\n\n`)), Buffer.alloc(1024)]));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const name = "test-mirror.rsa.pub";
  const signature = createSign("RSA-SHA1").update(archive).sign(privateKey);
  const signed = Buffer.concat([gzipSync(tarEntry(`.SIGN.RSA.${name}`, signature)), archive]);
  return {
    files: new Map([
      [`/${arch}/APKINDEX.tar.gz`, signed],
      ...packages.map(({ file, bytes }) => {
        // The name `apk` asks for is the package's and its version, which Alpine's file names are.
        return [`/${arch}/${path.basename(file)}`, bytes] as const;
      })
    ]),
    key: { name, pem: createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString() }
  };
}
