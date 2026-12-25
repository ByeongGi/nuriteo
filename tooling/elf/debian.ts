/**
 * Packages of Debian 13 for riscv64, as Debian built them: programs linked against the GNU C
 * library, where Alpine's are linked against musl. They are taken from snapshot.debian.org at
 * one moment, since the archive itself drops a version when the next one comes, and each is
 * checked against its digest. Everything lands in target/elf-toolchain/debian-root.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { fetchChecked, tarEntries, type RootEntry } from "./toolchain.ts";

const SNAPSHOT = "https://snapshot.debian.org/archive/debian/20261225T000000Z";
const OUT = path.join(fileURLToPath(new URL("../../", import.meta.url)), "target/elf-toolchain/debian-root");

/**
 * A root file system with bash, dash, the GNU tools, Python, Perl and a statically linked
 * busybox, and what they depend on. `base-files` is first: its links make `/lib` and `/sbin`
 * names of directories in `/usr`, where every other package has its files.
 */
const GLIBC_ROOT: readonly { readonly file: string; readonly sha256: string }[] = [
  {
    file: "pool/main/b/base-files/base-files_13.8+deb13u8_riscv64.deb",
    sha256: "0469b8533bbdbeb71009939962b08009b4a941b23cbf7890fb9c503bbcc34eb7"
  },
  {
    file: "pool/main/b/bash/bash_5.2.37-2+b10_riscv64.deb",
    sha256: "78b98784fea9e30fa1310aab8aef3784ee5a5f283293abc42fed9c50458acf6f"
  },
  {
    file: "pool/main/b/busybox/busybox-static_1.37.0-6+b9_riscv64.deb",
    sha256: "4add476d2b185c5b487c285b38d790f0881a7e4a8e2ddde835f917e770eb8633"
  },
  {
    file: "pool/main/c/coreutils/coreutils_9.7-3_riscv64.deb",
    sha256: "47b00d78d09c7921296f1b849cd04e5cdda7fd948abf17d8659efb906ac386d7"
  },
  {
    file: "pool/main/d/dash/dash_0.5.12-12_riscv64.deb",
    sha256: "13e788e65606b38378a4bdb35542c6da71f340925bcb595681f18fe380c7ff93"
  },
  {
    file: "pool/main/d/debconf/debconf_1.5.91_all.deb",
    sha256: "1ddc7e6c5925f748eefb7ca811d98e049f18c158bb21fbc7e122262ce6011e49"
  },
  {
    file: "pool/main/d/debianutils/debianutils_5.23.2_riscv64.deb",
    sha256: "cb82e23c85f7dcb1949768e3752c06cd125de993bc5a1057e25fd6a9edaaa468"
  },
  {
    file: "pool/main/d/dpkg/dpkg_1.22.22_riscv64.deb",
    sha256: "9250be9be7692d810f06582cea318fcb09c932270a1f324565e84c517c16e6ad"
  },
  {
    file: "pool/main/f/findutils/findutils_4.10.0-3_riscv64.deb",
    sha256: "3606249c01c4d7e3bb72446da5b130ac1811f72805ed02841fa5fa611bdfba95"
  },
  {
    file: "pool/main/g/gawk/gawk_5.2.1-2+b2_riscv64.deb",
    sha256: "b148cd5868a6b1ce864d7f19ca2aa58d5ccab1e284f9e0ffb45f61cd9209e029"
  },
  {
    file: "pool/main/g/gcc-14/gcc-14-base_14.2.0-19_riscv64.deb",
    sha256: "bb871e84c5c108463fa6a858e72f15cbf809f3888442b89941fc625449874206"
  },
  {
    file: "pool/main/g/grep/grep_3.11-4_riscv64.deb",
    sha256: "550c630b32108a65b3bea8fba6194ce60d9e5f30df8931f39ce776f8718287fc"
  },
  {
    file: "pool/main/a/acl/libacl1_2.3.2-2+b1_riscv64.deb",
    sha256: "9929497fdd0f08bb76b49d059005c327619447cefd46bea167a8e2944979a93f"
  },
  {
    file: "pool/main/a/attr/libattr1_2.5.2-3_riscv64.deb",
    sha256: "7780428a9d05d8d5659a632b90d52d1efe2cd79dd61300a744c342a53428afd5"
  },
  {
    file: "pool/main/b/bzip2/libbz2-1.0_1.0.8-6_riscv64.deb",
    sha256: "27c7937eb4d2e314e1f0a57a99a20c141c55f720e5ee93d2244de432fd247a55"
  },
  {
    file: "pool/main/g/glibc/libc-bin_2.41-12+deb13u5_riscv64.deb",
    sha256: "4f07f3899f15e04c43e4d8f148b46de683d47062aadcfb25e8432c5e6464eb97"
  },
  {
    file: "pool/main/g/glibc/libc6_2.41-12+deb13u5_riscv64.deb",
    sha256: "107a6b5d327f81122549b1c5bfa9cfdea2532c4fddd9e0211a915bdfdf22d7f5"
  },
  {
    file: "pool/main/libc/libcap2/libcap2_2.75-10+deb13u1+b3_riscv64.deb",
    sha256: "ef9e04266f4e9302f17e9acc0ce8cd4cad50d05539b8e64a4019a03e3f776699"
  },
  {
    file: "pool/main/libx/libxcrypt/libcrypt1_4.4.38-1_riscv64.deb",
    sha256: "85ae0d868b2a27043249ca332dac782a1a67e3171139b0f57d63414eaf4ec887"
  },
  {
    file: "pool/main/d/db5.3/libdb5.3t64_5.3.28+dfsg2-9_riscv64.deb",
    sha256: "3f8a92882a38f877711912c82d6013112b9c086bd83215a3adade0801b36c29c"
  },
  {
    file: "pool/main/e/expat/libexpat1_2.9.0-1~deb13u1_riscv64.deb",
    sha256: "c7cf285224886b6c1ce01f0f85a7cae4097e61eda3221be3521b3aff7058551c"
  },
  {
    file: "pool/main/libf/libffi/libffi8_3.4.8-2_riscv64.deb",
    sha256: "f2dc7319a32fb0af68723f781667aa876efb402301e9cb170d2979d394c11bfb"
  },
  {
    file: "pool/main/g/gcc-14/libgcc-s1_14.2.0-19_riscv64.deb",
    sha256: "16d3f9f534028615413d23f649e5d246baef48fe7db739ad564ef8b9a6e5587c"
  },
  {
    file: "pool/main/g/gmp/libgmp10_6.3.0+dfsg-3_riscv64.deb",
    sha256: "f09a7beea39293dc5047af3750d8359c9fe4fd9f35195e7bba5048e5a66b58d8"
  },
  {
    file: "pool/main/x/xz-utils/liblzma5_5.8.1-1+deb13u2_riscv64.deb",
    sha256: "26d2554c6cc1b37946cadcea9cda254e0884100599475f47b1cef6217c3171cd"
  },
  {
    file: "pool/main/libm/libmd/libmd0_1.1.0-2+b1_riscv64.deb",
    sha256: "b9d39f5d9bae99bdad80528fe6ffab501d0b0add8e2e388850b359a69094e64a"
  },
  {
    file: "pool/main/m/mpfr4/libmpfr6_4.2.2-1_riscv64.deb",
    sha256: "ccab43d7e92472ef15aa54a35947993563eb19c9f2e94755e6fcb40cc125c9c2"
  },
  {
    file: "pool/main/n/ncurses/libncursesw6_6.5+20250216-2_riscv64.deb",
    sha256: "16debd916a1ecd95f6449d5bb739015dbb0d4c07f5aaa2360f11d1028b182eac"
  },
  {
    file: "pool/main/p/pcre2/libpcre2-8-0_10.46-1~deb13u3_riscv64.deb",
    sha256: "66baf766f7c1e14cf0cd30c7d85cdd6dc7885c193f49f1909f0b3fecb9fd04d9"
  },
  {
    file: "pool/main/p/python3-defaults/libpython3-stdlib_3.13.5-1_riscv64.deb",
    sha256: "44caf58d63c1254e736a216963ab7fded04cce22435ae3bd58b3b22260fc286c"
  },
  {
    file: "pool/main/p/python3.13/libpython3.13-minimal_3.13.5-2+deb13u5_riscv64.deb",
    sha256: "5d170a02c4127b58cffe299d579803a32653e488e02eaa00548d54a7af589ca9"
  },
  {
    file: "pool/main/p/python3.13/libpython3.13-stdlib_3.13.5-2+deb13u5_riscv64.deb",
    sha256: "0a8cd5a602d1464cd67fe3c5b864cd062f0e5492768ff6dc80d0f4d2b371409b"
  },
  {
    file: "pool/main/r/readline/libreadline8t64_8.2-6_riscv64.deb",
    sha256: "a9a66fa49aed31e4d5ce6ab2fd4999ccc28bb185b58d645539ff6955c279eb47"
  },
  {
    file: "pool/main/libs/libselinux/libselinux1_3.8.1-1_riscv64.deb",
    sha256: "2d52c10ffed1597ec5a3dee58167f1f482fcb1b36aa9f9a79a1b0fe23a4bf470"
  },
  {
    file: "pool/main/libs/libsigsegv/libsigsegv2_2.14-1+b2_riscv64.deb",
    sha256: "dce80097d0b7a82c391bda13a6b2f1626b66fb948ae7f4c1b22c3b82c50ed15f"
  },
  {
    file: "pool/main/s/sqlite3/libsqlite3-0_3.46.1-7+deb13u2_riscv64.deb",
    sha256: "a878475db5df8361879060e65bfc7bc7ac7fa0e44635ac2107cf5bd7e497e330"
  },
  {
    file: "pool/main/o/openssl/libssl3t64_3.5.9-1~deb13u1_riscv64.deb",
    sha256: "78aaace4e2e72c8b17f99d43c5227974502de6b403f9b28aeb0831bb405ccdc8"
  },
  {
    file: "pool/main/s/systemd/libsystemd0_257.13-1~deb13u1_riscv64.deb",
    sha256: "2bd0bcb8e0e2d6996ede77fdb39893de9f8acaeb79d6701b2890a1a50fab644c"
  },
  {
    file: "pool/main/n/ncurses/libtinfo6_6.5+20250216-2_riscv64.deb",
    sha256: "9b902c0d5a1561c2e721fb90128281c9957ae6e37817acba2547aba91ff104ea"
  },
  {
    file: "pool/main/u/util-linux/libuuid1_2.41.5-0+deb13u1_riscv64.deb",
    sha256: "8855961e9dd50ae01e93d8ceebc1b717afa28d7f22dc3854e2286cf1cc1bed6c"
  },
  {
    file: "pool/main/libz/libzstd/libzstd1_1.5.7+dfsg-1_riscv64.deb",
    sha256: "5967f5f97bfb6e7a8036d4e615c0ecd6861a9bb686bd60ee0c81422581faf0ad"
  },
  {
    file: "pool/main/m/media-types/media-types_13.0.0_all.deb",
    sha256: "0788e4b0b72db1bcf74a19cb24c3511e7770ad0b341f0f30e361701c3072f53e"
  },
  {
    file: "pool/main/n/netbase/netbase_6.5_all.deb",
    sha256: "76bafa92947ebd37b0a6f9ec6570412041f56edebc1c66d323731216d318471e"
  },
  {
    file: "pool/main/o/openssl/openssl-provider-legacy_3.5.9-1~deb13u1_riscv64.deb",
    sha256: "47813b1b7b91ff0ed5026b85df9b4594c84b89e4cd47c65865be79cac5cb2060"
  },
  {
    file: "pool/main/p/perl/perl-base_5.40.1-6+deb13u1_riscv64.deb",
    sha256: "bffbdfe9454265e4880d67b69e97777a82855ae8fa50e0347802ea077b027bca"
  },
  {
    file: "pool/main/p/python3-defaults/python3_3.13.5-1_riscv64.deb",
    sha256: "44cae9510b54f2c017616043cac393cc5e8d667ba2b0b90b1a27e4564427c818"
  },
  {
    file: "pool/main/p/python3-defaults/python3-minimal_3.13.5-1_riscv64.deb",
    sha256: "ebdc6038fd6445bcb1adf696204e9bbbe3040505b38f4c8dcd1e0ddbc49ee462"
  },
  {
    file: "pool/main/p/python3.13/python3.13_3.13.5-2+deb13u5_riscv64.deb",
    sha256: "ac92204aed4659549e34a1b955509d96fd929ed1f298c2596a7c87d6435c10e0"
  },
  {
    file: "pool/main/p/python3.13/python3.13-minimal_3.13.5-2+deb13u5_riscv64.deb",
    sha256: "2d21f0475e95c00468421f914ecb3d7f89cd199617e5a6dc7c693e975c225156"
  },
  {
    file: "pool/main/r/readline/readline-common_8.2-6_all.deb",
    sha256: "f77e8aa0bf0de618f11cb0b21658a4ed60f177d63b3cf26d7fc3706b6d0eaaa9"
  },
  {
    file: "pool/main/s/sed/sed_4.9-2+deb13u1_riscv64.deb",
    sha256: "5609b085577382bda3158826cc07060690f94eeb3fd1ea21f4f931196c167694"
  },
  {
    file: "pool/main/t/tar/tar_1.35+dfsg-3.1_riscv64.deb",
    sha256: "cd396c8e84444895fa33cac0ff36da286adfa3fd13706f9944f32a17982317b7"
  },
  {
    file: "pool/main/t/tzdata/tzdata_2026f-0+deb13u1_all.deb",
    sha256: "2c1c561091402883430d0d47c57a3c0aa00b44afc8a6239265065a87211a5c11"
  },
  {
    file: "pool/main/z/zlib/zlib1g_1.3.dfsg+really1.3.1-1+deb13u1_riscv64.deb",
    sha256: "9ef7002c66324b32b66d894dbe2fd045db8fab38da32be5007c4a01ed0a7b495"
  }
];

/** The member of an `ar` archive whose name starts with `prefix`. */
function arMember(archive: Uint8Array, prefix: string): { readonly name: string; readonly bytes: Uint8Array } {
  const text = new TextDecoder();
  if (text.decode(archive.subarray(0, 8)) !== "!<arch>\n") throw new Error("not an ar archive");
  for (let at = 8; at + 60 <= archive.byteLength;) {
    const name = text
      .decode(archive.subarray(at, at + 16))
      .trim()
      .replace(/\/$/u, "");
    const size = Number(text.decode(archive.subarray(at + 48, at + 58)).trim());
    if (!Number.isInteger(size)) throw new Error("an ar member has no size");
    if (name.startsWith(prefix)) return { name, bytes: archive.subarray(at + 60, at + 60 + size) };
    at += 60 + size + (size & 1);
  }
  throw new Error(`the archive has no ${prefix}`);
}

/**
 * The files of a Debian package in the order it has them. A package is an `ar` archive whose
 * `data.tar` holds them, compressed with xz, which Node cannot read: the `xz` program does.
 */
export function debEntries(deb: Uint8Array): RootEntry[] {
  const { name, bytes } = arMember(deb, "data.tar");
  if (name === "data.tar") return tarEntries(bytes);
  if (name !== "data.tar.xz") throw new Error(`a package's files are in ${name}`);
  const ran = spawnSync("xz", ["-dc"], { input: bytes, maxBuffer: 1 << 30 });
  if (ran.status !== 0) throw new Error(`xz exited with ${ran.status}: is it installed?`);
  return tarEntries(ran.stdout);
}

/** The files of the packages of `GLIBC_ROOT`, each fetched and checked first when it is not there (about 30 MB). */
export function debianRoot(): RootEntry[] {
  return GLIBC_ROOT.flatMap(({ file, sha256 }) => {
    const deb = path.join(OUT, path.basename(file));
    if (!fs.existsSync(deb)) fetchChecked(`${SNAPSHOT}/${file}`, deb, sha256);
    return debEntries(fs.readFileSync(deb));
  });
}
