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
import { zstdDecompressSync } from "node:zlib";

import { fetchChecked, tarEntries, type RootEntry } from "./toolchain.ts";

const SNAPSHOT = "https://snapshot.debian.org/archive/debian/20261225T000000Z";
const OUT = path.join(fileURLToPath(new URL("../../", import.meta.url)), "target/elf-toolchain/debian-root");

type Pinned = { readonly file: string; readonly sha256: string };

/**
 * A root file system with bash, dash, the GNU tools, Python, Perl and a statically linked
 * busybox, and what they depend on. `base-files` is first: its links make `/lib` and `/sbin`
 * names of directories in `/usr`, where every other package has its files.
 */
const GLIBC_ROOT: readonly Pinned[] = [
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

/** systemd as pid 1 with its journal, the message bus its tools talk over, and what they need. */
const SYSTEMD_PACKAGES: readonly Pinned[] = [
  {
    file: "pool/main/s/systemd/systemd_257.13-1~deb13u1_riscv64.deb",
    sha256: "50dadfbfd84399e8f3c3bbc53ec43bb31f4fe06e555e32be2cfd576cf56487a0"
  },
  {
    file: "pool/main/s/systemd/systemd-sysv_257.13-1~deb13u1_riscv64.deb",
    sha256: "c7b41e1edfccc7a392b05c5426bb3f2cfc4ba76db40e01f431aa16e57627142c"
  },
  {
    file: "pool/main/s/systemd/libsystemd-shared_257.13-1~deb13u1_riscv64.deb",
    sha256: "06e4cd32e47aa2db652535e4196d112e17920e85cb61bff544064a3dfbf59735"
  },
  {
    file: "pool/main/d/dbus/dbus_1.16.2-2_riscv64.deb",
    sha256: "b6cede77f253d9eabe4f024163dc66874177e920ec462012eeed062955576ae7"
  },
  {
    file: "pool/main/d/dbus/dbus-daemon_1.16.2-2_riscv64.deb",
    sha256: "ccc2fa0cd6dd22c7ba5a6087e30d56210059633c3c6f7a57d6742125a35b8e79"
  },
  {
    file: "pool/main/d/dbus/dbus-bin_1.16.2-2_riscv64.deb",
    sha256: "cc9b08e04a446bd7260d6056e81145851bb0ea13ecfa5eef685d9fde2b9bd338"
  },
  {
    file: "pool/main/d/dbus/dbus-system-bus-common_1.16.2-2_all.deb",
    sha256: "262e9ec8aae4e38bfa341648f9498b29280a81458601e1c265a36a24771d120a"
  },
  {
    file: "pool/main/d/dbus/dbus-session-bus-common_1.16.2-2_all.deb",
    sha256: "98bd27836c7170839ed9c84b00daad9ed7155bd3d42e3f0ec3faf497aafa5f5f"
  },
  {
    file: "pool/main/d/dbus/libdbus-1-3_1.16.2-2_riscv64.deb",
    sha256: "0aed66b1f62fd8f038d4bbca4707b8214cb0b7550dd7789d27efa33f456ee7f9"
  },
  {
    file: "pool/main/s/systemd/libpam-systemd_257.13-1~deb13u1_riscv64.deb",
    sha256: "992aeebf7faa2cef14d2306ddf3281d63851e0171df6eeff0060dab323fc8b8b"
  },
  {
    file: "pool/main/u/util-linux/util-linux_2.41.5-0+deb13u1_riscv64.deb",
    sha256: "00f2e7a286dd570172ed2586c135ef249a29ef3f1683c74a8f209c9ca9b7b32c"
  },
  {
    file: "pool/main/u/util-linux/mount_2.41.5-0+deb13u1_riscv64.deb",
    sha256: "40cd019933efa3ed97d318a526a5784398f8552a811cbd4b6c23ad7551ad0a4f"
  },
  {
    file: "pool/main/u/util-linux/login_4.16.0-2+really2.41.5-0+deb13u1_riscv64.deb",
    sha256: "40757c243787c4f6fb10e05ace3684a3fca72945a353ab89aea318eeae59cdac"
  },
  {
    file: "pool/main/s/shadow/login.defs_4.17.4-2_all.deb",
    sha256: "b4bbb8242cbf5588de7aafeb9d578a3dee1db2891f444ab454fd30bd80ccf2b4"
  },
  {
    file: "pool/main/a/apparmor/libapparmor1_4.1.0-1_riscv64.deb",
    sha256: "f77c95360997f5e7435dde53f23deedbe7f1791eb23725de1b863713211053b0"
  },
  {
    file: "pool/main/a/audit/libaudit1_4.0.2-2+deb13u1_riscv64.deb",
    sha256: "69b65713b787512eef20c407ce9d02926e60af3c43bd2464a54ac7bea7b8c3fb"
  },
  {
    file: "pool/main/u/util-linux/libmount1_2.41.5-0+deb13u1_riscv64.deb",
    sha256: "6e699c242b9c82bd2e4fa6c33ef1d9579f4a6389f82beace2371aa9af3a4984d"
  },
  {
    file: "pool/main/u/util-linux/libblkid1_2.41.5-0+deb13u1_riscv64.deb",
    sha256: "1d40b51c92ed4ccd3e9d16f53022781e5a7f5fea983f2384ae49e7ba2c155e26"
  },
  {
    file: "pool/main/p/pam/libpam0g_1.7.0-5_riscv64.deb",
    sha256: "3d3174e530e5c95819ed68ef62d7f1cb51a9a16f512595c70e9443f93962ba4b"
  },
  {
    file: "pool/main/p/pam/libpam-modules_1.7.0-5_riscv64.deb",
    sha256: "7f7b549b606fa211798c63ee16f5f396643c23c77963347281b1404eda3fa04d"
  },
  {
    file: "pool/main/p/pam/libpam-runtime_1.7.0-5_all.deb",
    sha256: "b02792c9ed6174db695a653b95ef3629fdac3a73ba1eff1754ab161b5711bfbf"
  },
  {
    file: "pool/main/p/pam/libpam-modules-bin_1.7.0-5_riscv64.deb",
    sha256: "1d7f08dd204b3f381da56c71c9a2f0a9508aa54d874e39eac7108eec5b62d234"
  },
  {
    file: "pool/main/libs/libseccomp/libseccomp2_2.6.0-2_riscv64.deb",
    sha256: "17f38aef157c29f0b6633c5af9dec711a93aeb0af960ffd649034ee675a14c67"
  },
  {
    file: "pool/main/libc/libcap-ng/libcap-ng0_0.8.5-4+b1_riscv64.deb",
    sha256: "2d3a19435ca2479b992f47d7db0b8c598ce05cf88cb0103d91b3d76a1524681b"
  },
  {
    file: "pool/main/u/util-linux/libsmartcols1_2.41.5-0+deb13u1_riscv64.deb",
    sha256: "3ecb8527c53677526cbc89139859ca834f413b2b4d0f86f65fb7d4a582ccc19b"
  },
  {
    file: "pool/main/u/util-linux/liblastlog2-2_2.41.5-0+deb13u1_riscv64.deb",
    sha256: "fc6789882ef56d8b3f4a2d3d61a41cfc76597e9eb6710c30b70252d5cda985ec"
  },
  {
    file: "pool/main/s/systemd/libudev1_257.13-1~deb13u1_riscv64.deb",
    sha256: "20e69815e1c80172b98e0d2a2db7de4f2fc4af7bc9186f651b2226ccd16748d2"
  },
  {
    file: "pool/main/k/kmod/libkmod2_34.2-2_riscv64.deb",
    sha256: "ba5a8c327ee0001a464652c79dc2d086a4e9842106521362d1dec0e97c1995a2"
  },
  {
    file: "pool/main/p/procps/procps_4.0.4-9_riscv64.deb",
    sha256: "691f80b8d234a4674e260c833c4cb31d83e374a3dd3241ff37cd6db318522db4"
  },
  {
    file: "pool/main/p/procps/libproc2-0_4.0.4-9_riscv64.deb",
    sha256: "db2c78a8726667b5c39b48d8b5bd76600f68b2af347c7172028c818f7a748a7d"
  },
  {
    file: "pool/main/h/hostname/hostname_3.25_riscv64.deb",
    sha256: "bc80f7d2e752dc5ea888d9706be301ef05c7dad62ee63f1384b82465793f2390"
  },
  {
    file: "pool/main/l/linux-base/linux-sysctl-defaults_4.12.1_all.deb",
    sha256: "025ed30ad079eaad556483db388e6dfb37dfda80dbd251a8a69dadd415fcb27a"
  }
];

/**
 * What the root needs besides to build Rust programs: rustc with the LLVM it loads and the
 * standard library's crates, cargo, and gcc with binutils and the C library's files to link.
 */
const RUST_PACKAGES: readonly Pinned[] = [
  {
    file: "pool/main/b/binutils/binutils_2.44-3_riscv64.deb",
    sha256: "ddf2b4062fa81d395ac30e300ca311d32d651ac8b90054c36796291a20e6ead7"
  },
  {
    file: "pool/main/b/binutils/binutils-common_2.44-3_riscv64.deb",
    sha256: "675d2dd0e92cc1a568ef1ad894085279edb443310eac1ff4bf1b0d6b0692c692"
  },
  {
    file: "pool/main/b/binutils/binutils-riscv64-linux-gnu_2.44-3_riscv64.deb",
    sha256: "ae60bead73969d094213e84acc44c439355ebf1c14b3caf243a238a1b7bcdd2f"
  },
  {
    file: "pool/main/r/rustc/cargo_1.85.1+dfsg1-1+deb13u1_riscv64.deb",
    sha256: "679d4a2a4309cc82fc6fe7cee44827a188bca6cbf8b08c4a291aae7c1ead03b5"
  },
  {
    file: "pool/main/g/gcc-defaults/cpp_14.2.0-1_riscv64.deb",
    sha256: "c9532105be39176de36e85a3ab14e712eaf0804c69abe8d4ff96ab15cb329623"
  },
  {
    file: "pool/main/g/gcc-14/cpp-14_14.2.0-19_riscv64.deb",
    sha256: "9d8c472b70ceda3df4d8bb678deb07d22018c75759a3c1f7cdc931276926176e"
  },
  {
    file: "pool/main/g/gcc-14/cpp-14-riscv64-linux-gnu_14.2.0-19_riscv64.deb",
    sha256: "dc0d479fddb20b44faf24d3238a004c1e4f3c8767ae973205ceccb8146c13b21"
  },
  {
    file: "pool/main/g/gcc-defaults/cpp-riscv64-linux-gnu_14.2.0-1_riscv64.deb",
    sha256: "40151e60a03677acd829c9b93cebadbe16963c89cffe396a666962bf2955631d"
  },
  {
    file: "pool/main/g/gcc-defaults/gcc_14.2.0-1_riscv64.deb",
    sha256: "6f1ee79977470cb2867581cc98b7aaafcc263ddc675c7e61201174f9c734744b"
  },
  {
    file: "pool/main/g/gcc-14/gcc-14_14.2.0-19_riscv64.deb",
    sha256: "4bd5c3076d7c1d3e96f4349dfe03e378e7a6efa4a560b0a8a127ec501520af95"
  },
  {
    file: "pool/main/g/gcc-14/gcc-14-riscv64-linux-gnu_14.2.0-19_riscv64.deb",
    sha256: "a614eab8d3e81ce644adb77594c3a2021f93ad36a6976cb35182dcfdbeb837b3"
  },
  {
    file: "pool/main/g/gcc-defaults/gcc-riscv64-linux-gnu_14.2.0-1_riscv64.deb",
    sha256: "80b7ed93a84587e17eee478da5331dfb8864c66d61b981605de5ac1afa850a8d"
  },
  {
    file: "pool/main/g/gcc-14/libasan8_14.2.0-19_riscv64.deb",
    sha256: "20402f20123d50ccb5525f61af51edee8961e86f00e6db0114f092065a91601d"
  },
  {
    file: "pool/main/g/gcc-14/libatomic1_14.2.0-19_riscv64.deb",
    sha256: "ebaf12b2de00a4b567f70c629c0ff744dc92491029b3219d59c05c733f200c65"
  },
  {
    file: "pool/main/b/binutils/libbinutils_2.44-3_riscv64.deb",
    sha256: "2b2e0ede3363ce51f81cc67a78e48769494dbd9c6e27b88037b291f8fdb9f092"
  },
  {
    file: "pool/main/b/brotli/libbrotli1_1.1.0-2+deb13u1_riscv64.deb",
    sha256: "93f980dac5148465d122e115062f9052c43a8ae3f6115c9776ba1441f46f0d31"
  },
  {
    file: "pool/main/libb/libbsd/libbsd0_0.12.2-2_riscv64.deb",
    sha256: "1ba7054b1de3931ebe3a7be38a1ba3cd5dbfe4eb647fc259425af8db76f89660"
  },
  {
    file: "pool/main/g/glibc/libc-dev-bin_2.41-12+deb13u5_riscv64.deb",
    sha256: "cfb3bc1686576292362c2989cfc176a76a3bd513f1e4a5b800f023075a9b85af"
  },
  {
    file: "pool/main/g/glibc/libc6-dev_2.41-12+deb13u5_riscv64.deb",
    sha256: "2dc323eca5898a6792e6e41779f50d317f0e919da1856c5d9b306142b53fe3e7"
  },
  {
    file: "pool/main/g/gcc-14/libcc1-0_14.2.0-19_riscv64.deb",
    sha256: "513e69786b0bf0794be7a381c8b9b11f89b0eefd29253238e1b225a9c5f9f3cc"
  },
  {
    file: "pool/main/e/e2fsprogs/libcom-err2_1.47.2-3+b12_riscv64.deb",
    sha256: "3a922c714a2eab2fd5860cbb7dc9a619dd2d4b60f8111b49c7b9583c74f469c4"
  },
  {
    file: "pool/main/libx/libxcrypt/libcrypt-dev_4.4.38-1_riscv64.deb",
    sha256: "dd62fc6aab1d993726134da2081c4e7a834b9c6948713496e3e60294a17cc553"
  },
  {
    file: "pool/main/b/binutils/libctf-nobfd0_2.44-3_riscv64.deb",
    sha256: "81842ce7e0a370c336568326f112b6e64a70aeaaeedd7d0b05e4e17eac1f44ce"
  },
  {
    file: "pool/main/b/binutils/libctf0_2.44-3_riscv64.deb",
    sha256: "760c1be78ac01bc4147a99d8f33d0eaf8c01d626216f60e08665b08dfcf844e2"
  },
  {
    file: "pool/main/c/curl/libcurl4t64_8.14.1-2+deb13u7_riscv64.deb",
    sha256: "34696964e53f18bc9e284e6f4322a4fae3e1d552a81a3f3da72d608f77d4d888"
  },
  {
    file: "pool/main/libe/libedit/libedit2_3.1-20250104-1_riscv64.deb",
    sha256: "7a770e1c14a7b587e46423fd29f531f4af0e7beca543a241ce9628dd50256d5e"
  },
  {
    file: "pool/main/g/gcc-14/libgcc-14-dev_14.2.0-19_riscv64.deb",
    sha256: "d7811e6b1984251d786b2ca938ae7f21fdf9d0d8364f0bd85b1d87bf17e82db5"
  },
  {
    file: "pool/main/libg/libgit2/libgit2-1.9_1.9.0+ds-2+deb13u1_riscv64.deb",
    sha256: "863fe7379bf08acb5be916c12dbeb734d27ce9fc81a331d03bec0b2e54994957"
  },
  {
    file: "pool/main/g/gnutls28/libgnutls30t64_3.8.9-3+deb13u4_riscv64.deb",
    sha256: "2afdbd6c5ec40b2981d95949b34d04a8b404245336485cc97ee09c29c4549f23"
  },
  {
    file: "pool/main/g/gcc-14/libgomp1_14.2.0-19_riscv64.deb",
    sha256: "0d457810c609eed431d438aa3e7a0c5a6974d3dca8e16ecd8fe38a949ba63b0f"
  },
  {
    file: "pool/main/b/binutils/libgprofng0_2.44-3_riscv64.deb",
    sha256: "8cc591ec74e6a5e9d1b6eade4b7e12d5fe89367b0ef47dfad5b700c6c1fabf97"
  },
  {
    file: "pool/main/k/krb5/libgssapi-krb5-2_1.21.3-5+deb13u1_riscv64.deb",
    sha256: "5c6548bd80842cc7b96b50a926606ca2cdc3510508f1a598f92730ef5dce7e28"
  },
  {
    file: "pool/main/n/nettle/libhogweed6t64_3.10.1-1_riscv64.deb",
    sha256: "627a0a47e5256c2e681fb6405b68b12e4c16b193afdaa1c63d67b891baf8fb51"
  },
  {
    file: "pool/main/h/http-parser/libhttp-parser2.9_2.9.4-6+b2_riscv64.deb",
    sha256: "6bf95696a2e2220915300c7226187e503757f4b091f64572e5d95d4a24a8a716"
  },
  {
    file: "pool/main/libi/libidn2/libidn2-0_2.3.8-2_riscv64.deb",
    sha256: "bbedb5eacf03878007aa288e8993b0ca7509282366d94a5399fbdd19f79b9fe3"
  },
  {
    file: "pool/main/i/isl/libisl23_0.27-1_riscv64.deb",
    sha256: "a1f2887d542e7cea6983a4c8128dbbe364838b345df8debb7e5740c486274cbf"
  },
  {
    file: "pool/main/g/gcc-14/libitm1_14.2.0-19_riscv64.deb",
    sha256: "ae4dea7b54fb4b15e5b3e2fc7118681e8586aab3a760e7bc75ad485f3b8d706b"
  },
  {
    file: "pool/main/j/jansson/libjansson4_2.14-2+b3_riscv64.deb",
    sha256: "e1733fcdcb84cb9da1e16ccbc520ee4057850ab1434a38c9d42efa2f11d883d2"
  },
  {
    file: "pool/main/k/krb5/libk5crypto3_1.21.3-5+deb13u1_riscv64.deb",
    sha256: "68a070fafe6c866ed5f720516cc3e9c7d4e31b3ca1c5474eafd54889cd3b9120"
  },
  {
    file: "pool/main/k/keyutils/libkeyutils1_1.6.3-6_riscv64.deb",
    sha256: "7ecada902f4f5ca27d3bbf97d3f3bd3974d284fae231257d30c09f92942e702e"
  },
  {
    file: "pool/main/k/krb5/libkrb5-3_1.21.3-5+deb13u1_riscv64.deb",
    sha256: "d54f89626dc5ad82402da1d3d311941c91e26e82cbb2409e070b6308fa8ae51e"
  },
  {
    file: "pool/main/k/krb5/libkrb5support0_1.21.3-5+deb13u1_riscv64.deb",
    sha256: "e257753081d457c92146f48e7c149a4785eb23045d7635da97eb4bc3e6182a4a"
  },
  {
    file: "pool/main/o/openldap/libldap2_2.6.10+dfsg-1_riscv64.deb",
    sha256: "4023013f687f993bbeaca93d573bcbf1b2f7b0b545a697d030bcebc42d728b9a"
  },
  {
    file: "pool/main/l/llvm-toolchain-19/libllvm19_19.1.7-3+b1_riscv64.deb",
    sha256: "14ac302f9c0111f0ee5559aec7cf2afb028f878e731bcf46722d54a7d0282757"
  },
  {
    file: "pool/main/g/gcc-14/liblsan0_14.2.0-19_riscv64.deb",
    sha256: "e3a51783a09121165140d41f624e7bf4005cd04aa92b73508e977e5857ab9c67"
  },
  {
    file: "pool/main/m/mbedtls/libmbedcrypto16_3.6.6-0.1~deb13u1_riscv64.deb",
    sha256: "6c5242f85103a7c2939321d9caa40a21bb2a2f94b60ea6228f25ed57447c2190"
  },
  {
    file: "pool/main/m/mbedtls/libmbedtls21_3.6.6-0.1~deb13u1_riscv64.deb",
    sha256: "43c53cb2e66a9a422ea19443d9ef27546572aafcf980366b4dfec5997a0901f2"
  },
  {
    file: "pool/main/m/mbedtls/libmbedx509-7_3.6.6-0.1~deb13u1_riscv64.deb",
    sha256: "a0f8147f9c725c87af2b61e90e47a8fc585c6f82778f155ff2252fa0a74c3003"
  },
  {
    file: "pool/main/m/mpclib3/libmpc3_1.3.1-1+b3_riscv64.deb",
    sha256: "e7525c563ee18a80c6d40f1652aafaddf56e17a6a5d94ea2dafa600d0792d93e"
  },
  {
    file: "pool/main/n/nettle/libnettle8t64_3.10.1-1_riscv64.deb",
    sha256: "c69e8bd70176287e5edc802606ebe348c90ce7e0944c85bd86badbbe07ad4198"
  },
  {
    file: "pool/main/n/nghttp2/libnghttp2-14_1.64.0-1.1+deb13u2_riscv64.deb",
    sha256: "c71cee03230a41559077a35699642e7a66719692c25b6ce235ff4a17d45bb400"
  },
  {
    file: "pool/main/n/nghttp3/libnghttp3-9_1.8.0-1_riscv64.deb",
    sha256: "84cf89bf1e4ccd166d85673ddbe876d3e37ea12b9a3d7b9093cda9ff1889f459"
  },
  {
    file: "pool/main/p/p11-kit/libp11-kit0_0.25.5-3_riscv64.deb",
    sha256: "e9229b3d60ad109da1304aababf9b762474bf2b6dcba071a3029ca127e93084a"
  },
  {
    file: "pool/main/libp/libpsl/libpsl5t64_0.21.2-1.1+b1_riscv64.deb",
    sha256: "c22214553c77746316eb6f2bbbd59cc9460e6dffecd7990be13fe099ac064177"
  },
  {
    file: "pool/main/r/rtmpdump/librtmp1_2.4+20151223.gitfa8646d.1-2+b5_riscv64.deb",
    sha256: "41ebf6426f931edc22b89a8abb30ee3a8b5d9f72d6e358b4a5ceb04ad4513fc5"
  },
  {
    file: "pool/main/c/cyrus-sasl2/libsasl2-2_2.1.28+dfsg1-9_riscv64.deb",
    sha256: "5dd5c6c1b32a20ceb6da07e923430d1d91ba3c05049d74ad1ddca0a55f9d2cd5"
  },
  {
    file: "pool/main/c/cyrus-sasl2/libsasl2-modules-db_2.1.28+dfsg1-9_riscv64.deb",
    sha256: "d2c43fefb768a4c1171c6dd67007f2b83e0b855e996930fee740af6391779d9c"
  },
  {
    file: "pool/main/b/binutils/libsframe1_2.44-3_riscv64.deb",
    sha256: "04a57c2d769c2532b96ec8064daf9e15b3bffcc80e5931c0d99e88d9cb9547f6"
  },
  {
    file: "pool/main/libs/libssh2/libssh2-1t64_1.11.1-1+deb13u2_riscv64.deb",
    sha256: "6e0d7817b563640a52874d27b25e0ccdf525ce14b29e187f64d64ecf1fc40237"
  },
  {
    file: "pool/main/r/rustc/libstd-rust-1.85_1.85.1+dfsg1-1+deb13u1_riscv64.deb",
    sha256: "74912022860fd462b04b9881e9023360e4e9906b17f5ce476d5229fb29a55228"
  },
  {
    file: "pool/main/r/rustc/libstd-rust-dev_1.85.1+dfsg1-1+deb13u1_riscv64.deb",
    sha256: "948a12e8b28583b26380ff48fe9141f55028383c9e899fb058189614d25a9609"
  },
  {
    file: "pool/main/g/gcc-14/libstdc++6_14.2.0-19_riscv64.deb",
    sha256: "f285313f34e0d8f65463c669fac8eb29760a3f3fd6459005dd3110cdd2b10fd7"
  },
  {
    file: "pool/main/libt/libtasn1-6/libtasn1-6_4.20.0-2+deb13u1_riscv64.deb",
    sha256: "588d3be1be14a9ccf40cb2f257429840e689798cfc4a85300b9a673ed77439c1"
  },
  {
    file: "pool/main/g/gcc-14/libtsan2_14.2.0-19_riscv64.deb",
    sha256: "e0eb30d78b9cf21566e55e7918cbfe76ecb5f1e8b5088d76b1b14f066992482b"
  },
  {
    file: "pool/main/g/gcc-14/libubsan1_14.2.0-19_riscv64.deb",
    sha256: "1aaad6a83a337cb8d8568d5db6fbb1457baba0016cd09f5d836c5bccc3fe3562"
  },
  {
    file: "pool/main/libu/libunistring/libunistring5_1.3-2_riscv64.deb",
    sha256: "8075f64a8589ae75d1400625b004f615aac3cd4bd0447680b505dd905e4f5062"
  },
  {
    file: "pool/main/libx/libxml2/libxml2_2.12.7+dfsg+really2.9.14-2.1+deb13u3_riscv64.deb",
    sha256: "77004ef1c170a52c598b66e305542b33b128e24289aee1a447203b3b625dc932"
  },
  {
    file: "pool/main/z/z3/libz3-4_4.13.3-1_riscv64.deb",
    sha256: "d88894828afe069beb9a5a22750d02061156ff3fafa0cede8f7adef7fe18e3fa"
  },
  {
    file: "pool/main/l/linux/linux-libc-dev_6.12.107-1_all.deb",
    sha256: "dc68dd53c7356598d005866da0d19d7bd33af2a62971aced624cdf04492902b4"
  },
  {
    file: "pool/main/r/rpcsvc-proto/rpcsvc-proto_1.4.3-1+b2_riscv64.deb",
    sha256: "c4fd6438e7ce3b9273a52a9645649e478f389c5da1df2c3da33c9bcb728898b2"
  },
  {
    file: "pool/main/r/rustc/rustc_1.85.1+dfsg1-1+deb13u1_riscv64.deb",
    sha256: "f4304e9499321a83d1283184a1689bf39be25c6fd860b068577771ebbad41fe1"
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
 * `data.tar` holds them, compressed with zstd, as Ubuntu does, or with xz, which Node cannot
 * read: the `xz` program does.
 */
export function debEntries(deb: Uint8Array): RootEntry[] {
  const { name, bytes } = arMember(deb, "data.tar");
  if (name === "data.tar") return tarEntries(bytes);
  if (name === "data.tar.zst") return tarEntries(zstdDecompressSync(bytes));
  if (name !== "data.tar.xz") throw new Error(`a package's files are in ${name}`);
  const ran = spawnSync("xz", ["-dc"], { input: bytes, maxBuffer: 1 << 30 });
  if (ran.status !== 0) throw new Error(`xz exited with ${ran.status}: is it installed?`);
  return tarEntries(ran.stdout);
}

/** The files of `packages`, each fetched and checked first when it is not there. */
function unpacked(packages: readonly Pinned[]): RootEntry[] {
  return packages.flatMap(({ file, sha256 }) => {
    const deb = path.join(OUT, path.basename(file));
    if (!fs.existsSync(deb)) fetchChecked(`${SNAPSHOT}/${file}`, deb, sha256);
    return debEntries(fs.readFileSync(deb));
  });
}

/** The files of the root with the shells, the tools, Python and Perl (about 30 MB of packages). */
export function debianRoot(): RootEntry[] {
  return unpacked(GLIBC_ROOT);
}

/** That root with systemd in it. */
export function debianSystemdRoot(): RootEntry[] {
  return unpacked([...GLIBC_ROOT, ...SYSTEMD_PACKAGES]);
}

/** That root with the Rust toolchain and gcc in it (about 190 MB of packages). */
export function debianRustRoot(): RootEntry[] {
  return unpacked([...GLIBC_ROOT, ...RUST_PACKAGES]);
}
