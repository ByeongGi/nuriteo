/**
 * Ubuntu 26.04 for riscv64, as Ubuntu built it: for the processors of the RVA23 profile, whose
 * vector instructions its C library and its dynamic linker run without asking. The base root
 * file system is a release of its own, which stays where it is; the packages are those of the
 * release too. All are checked against their digests and land in target/elf-toolchain/ubuntu-root.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { debEntries } from "./debian.ts";
import { fetchChecked, tarEntries, type RootEntry } from "./toolchain.ts";

const BASE = {
  url: "https://cdimage.ubuntu.com/ubuntu-base/releases/26.04/release/ubuntu-base-26.04.1-base-riscv64.tar.gz",
  sha256: "7f7ae20cd8fb4bd15f99d40b68e8e3820086b5e35c639602d72c28d1748d48e8"
};
const ARCHIVE = "http://ports.ubuntu.com/ubuntu-ports";
const OUT = path.join(fileURLToPath(new URL("../../", import.meta.url)), "target/elf-toolchain/ubuntu-root");

/** Python, which the base does not have, and what it needs beyond it. */
const PYTHON: readonly { readonly file: string; readonly sha256: string }[] = [
  {
    file: "pool/main/e/expat/libexpat1_2.7.4-1_riscv64.deb",
    sha256: "da82fef94c3cf7c99fd972e13033149d7c26d68305a243127d52aad9e2f448ca"
  },
  {
    file: "pool/main/libf/libffi/libffi8_3.5.2-4_riscv64.deb",
    sha256: "db2e4543edcdbf0eb32cd7beead725a281ce380a8320e7b0f2ae75f47eb0a339"
  },
  {
    file: "pool/main/p/python3.14/libpython3.14-minimal_3.14.4-1_riscv64.deb",
    sha256: "f4d9bcad5b4e30dbd85a5c7c6085fe230c034f21c89b4dde9454db467e83e145"
  },
  {
    file: "pool/main/p/python3.14/libpython3.14-stdlib_3.14.4-1_riscv64.deb",
    sha256: "799c023c0118afe096807874d5670a4b19b6e948253fcf12448121f2dacd10c0"
  },
  {
    file: "pool/main/s/sqlite3/libsqlite3-0_3.46.1-9_riscv64.deb",
    sha256: "c272ce4bf9eec221c8b740f96731ed54e1bb84addc5dcdf19ef534147af67f33"
  },
  {
    file: "pool/main/p/python3-defaults/python3-minimal_3.14.3-0ubuntu2_riscv64.deb",
    sha256: "9c3e651e0f9bc9c8d8a0c11081784c2b99d920fa76653b466fa166fc5382833b"
  },
  {
    file: "pool/main/p/python3.14/python3.14-minimal_3.14.4-1_riscv64.deb",
    sha256: "e8b1c80921f21229b7f251b4e97a650c274a56e411d2db2f2cf64b4b4ca99c81"
  }
];

/** The files of the base and of Python, in the order they are to be made. */
export function ubuntuRoot(): RootEntry[] {
  fs.mkdirSync(OUT, { recursive: true });
  const base = path.join(OUT, path.basename(BASE.url));
  if (!fs.existsSync(base)) fetchChecked(BASE.url, base, BASE.sha256);
  return [
    ...tarEntries(gunzipSync(fs.readFileSync(base))),
    ...PYTHON.flatMap(({ file, sha256 }) => {
      const deb = path.join(OUT, path.basename(file));
      if (!fs.existsSync(deb)) fetchChecked(`${ARCHIVE}/${file}`, deb, sha256);
      return debEntries(fs.readFileSync(deb));
    })
  ];
}
