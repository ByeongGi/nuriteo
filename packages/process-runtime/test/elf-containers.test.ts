/**
 * An image as registries have them, run by the programs that run containers: an OCI image
 * layout of two layers, made here from Alpine's packages, unpacked onto an overlay for crun and
 * for runc, and given to podman, which pulls, runs, enters, stops and builds. As root, and as a
 * user who has nothing but a range of subordinate ids. No registry is asked for anything.
 *
 * Needs `pnpm build:elf-fixtures`. podman takes some minutes: `--without-podman` leaves it out.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";

import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import {
  alpineRoot,
  DEFAULT_NETWORK_PACKAGES,
  NFT_PACKAGES,
  PODMAN_PACKAGES,
  RUNTIMES_ROOT,
  TUNNEL_PACKAGES,
  type RootEntry
} from "../../../tooling/elf/toolchain.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { asRoot, bootMachine, drain, explain, installRoot, shutdown, spawn, wait, type Machine } from "./harness.ts";

const encoder = new TextEncoder();
const withPodman = !process.argv.includes("--without-podman");
const ENV = ["PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", "TMPDIR=/var/tmp"];
/** The user of the tests, with a directory of its own that lets its programs gain what they ask for. */
const USER_ENV = [...ENV, "HOME=/home/user", "XDG_RUNTIME_DIR=/run/user/1000"];

/** A tar of the entries, each owned by root, with a directory two packages have in it once. */
function tar(entries: readonly RootEntry[]): Uint8Array {
  const once = new Map(entries.map((entry) => [entry.path, entry])).values();
  const blocks = [...once].flatMap((entry) => {
    const header = new Uint8Array(512);
    const put = (at: number, text: string): void => header.set(encoder.encode(text), at);
    const octal = (at: number, length: number, value: number): void =>
      put(at, value.toString(8).padStart(length - 1, "0"));
    const bytes = entry.kind === "file" ? entry.bytes : new Uint8Array();
    put(0, entry.kind === "dir" ? `${entry.path}/` : entry.path);
    octal(100, 8, "mode" in entry ? entry.mode : 0o777);
    octal(108, 8, 0);
    octal(116, 8, 0);
    octal(124, 12, bytes.byteLength);
    octal(136, 12, 0);
    put(148, " ".repeat(8));
    put(156, { file: "0", link: "1", symlink: "2", dir: "5" }[entry.kind]);
    if ("target" in entry) put(157, entry.target);
    put(257, "ustar\u000000");
    octal(
      148,
      7,
      header.reduce((sum, byte) => sum + byte, 0)
    );
    return [header, bytes, new Uint8Array(-bytes.byteLength & 511)];
  });
  return Buffer.concat([...blocks, new Uint8Array(1024)]);
}

/** The files of an image layout (`oci-layout`, `index.json` and the blobs) of these layers, lowest first. */
function imageLayout(at: string, layers: readonly Uint8Array[], config: object): RootEntry[] {
  const blobs: RootEntry[] = [];
  const blob = (mediaType: string, bytes: Uint8Array): object => {
    const digest = createHash("sha256").update(bytes).digest("hex");
    blobs.push({ kind: "file", path: `${at}/blobs/sha256/${digest}`, mode: 0o644, bytes });
    return { mediaType, digest: `sha256:${digest}`, size: bytes.byteLength };
  };
  const json = (value: object): Uint8Array => encoder.encode(JSON.stringify(value));
  const type = (name: string): string => `application/vnd.oci.image.${name}`;
  const diffs = layers.map((layer) => `sha256:${createHash("sha256").update(layer).digest("hex")}`);
  const manifest = {
    schemaVersion: 2,
    mediaType: type("manifest.v1+json"),
    config: blob(
      type("config.v1+json"),
      json({ architecture: "riscv64", os: "linux", config, rootfs: { type: "layers", diff_ids: diffs } })
    ),
    layers: layers.map((layer) => blob(type("layer.v1.tar+gzip"), zlib.gzipSync(layer)))
  };
  const index = { schemaVersion: 2, manifests: [blob(type("manifest.v1+json"), json(manifest))] };
  return [
    ...[at, `${at}/blobs`, `${at}/blobs/sha256`].map((path) => ({ kind: "dir", path, mode: 0o755 }) as const),
    { kind: "file", path: `${at}/oci-layout`, mode: 0o644, bytes: json({ imageLayoutVersion: "1.0.0" }) },
    { kind: "file", path: `${at}/index.json`, mode: 0o644, bytes: json(index) },
    ...blobs
  ];
}

const APPLETS = "cat echo hostname id ip ls nc ps rm sleep stat touch true wc".split(" ");
const text = (path: string, content: string): RootEntry => ({
  kind: "file",
  path,
  mode: 0o644,
  bytes: encoder.encode(content)
});
/** Alpine's C library and shell, and on top a layer that adds, replaces and takes away. */
const IMAGE = imageLayout(
  "var/image",
  [
    tar([
      ...alpineRoot(["musl", "busybox", "busybox-binsh"]).filter((entry) => !/^(etc|lib\/modules)\//u.test(entry.path)),
      ...APPLETS.map((name) => ({ kind: "symlink", path: `bin/${name}`, target: "busybox" }) as const),
      text("etc/passwd", "root:x:0:0:root:/root:/bin/sh\nguest:x:405:100:guest:/:/bin/sh\n"),
      text("etc/group", "root:x:0:\nusers:x:100:\n"),
      text("etc/name", "one\n"),
      text("etc/gone", "gone\n"),
      { kind: "dir", path: "opt", mode: 0o755 },
      text("opt/old", "old\n")
    ]),
    tar([
      text("etc/name", "two\n"),
      text("etc/.wh.gone", ""),
      { kind: "dir", path: "opt", mode: 0o755 },
      text("opt/.wh..wh..opq", ""),
      text("opt/new", "new\n")
    ])
  ],
  { Env: ["PATH=/bin", "WHICH=the image's"], Cmd: ["sh", "-c", 'cat /etc/name; echo "$WHICH"'], WorkingDir: "/opt" }
);

/**
 * Unpacks the image as a runtime's storage does, each layer in a directory with its whiteouts
 * as an overlay has them, and mounts them together under `$B/rootfs`.
 */
const UNPACK = `set -e; exec 2>&1; mkdir -p $B; cd $B
digests() { grep -o 'sha256:[0-9a-f]*'; }; blob() { echo /var/image/blobs/sha256/\${1#sha256:}; }
manifest=$(blob $(digests < /var/image/index.json)); lower=; n=0
for layer in $(digests < $manifest | tail -n +2); do
  n=$((n + 1)); mkdir $n; tar -xzf $(blob $layer) -C $n
  for w in $(cd $n; find . -name '.wh.*'); do
    rm $n/$w; case $w in
      *.wh..wh..opq) setfattr -n $SPACE.overlay.opaque -v y $n/\${w%/*};;
      *) mknod $n/\${w%/*}/\${w##*/.wh.} c 0 0;;
    esac
  done
  lower=$n\${lower:+:$lower}
done
mkdir up work rootfs; mount -t overlay overlay -o lowerdir=$lower,upperdir=up,workdir=work$MORE rootfs; set +e
`;
/** Runs it: the spec the runtime makes, with another command and a root that may be changed. */
const RUN = `$C spec $SPEC
sed -i 's/"terminal": true/"terminal": false/; s/"readonly": true/"readonly": false/
  s#^\\(.*\\)"sh"$#\\1"sh", "-c", "id -u; cat /etc/name; ls /opt; cat /etc/gone; echo changed > /etc/name; rm /opt/new; exit 3"#' config.json
$C --root $B/state run box; echo "ends with $?"; rm config.json
cat up/etc/name; stat -c %F up/opt/new; cat 1/etc/name 2/etc/name; rm -r up/*
`;
const RUN_OUTPUT = `0
two
new
cat: can't open '/etc/gone': No such file or directory
ends with 3
changed
character special file
one
two
`;

/**
 * The image in podman: run, kept, entered and stopped, and the base of another. Root's containers
 * have a control group, which limits and holds them; without systemd podman makes none for a user.
 */
const PODMAN = `exec 2>&1; mkdir -p $HOME/work; cd $HOME/work
podman pull -q oci:/var/image | wc -c; podman tag $(podman images -q) box
P="--network=none --pull=never"
podman run --rm $P box; podman run --rm $P --user guest -w / box sh -c 'id; pwd; touch /etc/mine; exit 4'; echo "ends with $?"
podman run -d --name kept $P --pids-limit 20 --hostname inside box sh -c 'trap "echo told; exit 5" TERM; echo up; while :; do sleep 0.2; done' > id
for t in $(seq 20); do podman logs kept | grep -q up && break; sleep 0.5; done
podman exec kept sh -c 'hostname; cat /proc/1/comm; echo more > /opt/more'; podman diff kept | sort
if test $(id -u) = 0; then cat /sys/fs/cgroup$(podman inspect -f '{{.State.CgroupPath}}' kept)/pids.max
  podman pause kept > id; podman inspect -f '{{.State.Status}}' kept; podman unpause kept > id; fi
podman stop kept > id; podman logs kept; podman inspect -f '{{.State.Status}} {{.State.ExitCode}}' kept; podman rm kept > id
echo "from outside" > given
printf '%s\\n' 'FROM box' 'COPY given /opt/given' 'RUN cat /opt/given && echo "by $(id -u)" > /opt/made' 'CMD ["cat", "/opt/given", "/opt/made"]' > Containerfile
podman build -q $P -t made . | wc -c; podman run --rm $P made; podman ps -aq | wc -l
`;
const podmanOutput = (held: string): string => `65
two
the image's
uid=405(guest) gid=100(users) groups=100(users)
/
touch: /etc/mine: Permission denied
ends with 4
inside
sh
A /opt/more
C /etc
C /opt
${held}up
told
exited 5
65
from outside
by 0
0
`;

/** A server that says its name, and a client that asks until it is there. */
const SERVER = `exec 2>&1
mkdir -p $HOME/work; cd $HOME/work
SERVE='while :; do echo "by $(hostname)" | nc -l -p 80; done'; ASK='ask() { for t in 1 2 3 4 5 6 7 8 9; do nc -w 2 "$@" < /dev/null 2> /dev/null && return; sleep 0.3; done; echo nobody; }'; eval "$ASK"
`;

/**
 * The network podman gives containers of root: a bridge, with addresses and ports by iptables,
 * which makes rules of nftables, and on a network of its own names too, by aardvark-dns.
 * The image is there from `PODMAN`. Who asks for the published port is this machine by two of
 * its addresses, and a container by the address of the bridge; the last is on another network.
 */
const PODMAN_NETWORK = `${SERVER}mkdir -p /var/run
podman run -d --name web --hostname web --pull=never -p 8080:80 box sh -c "$SERVE" > id
podman inspect -f '{{.NetworkSettings.IPAddress}} {{.NetworkSettings.Gateway}}' web
ask 127.0.0.1 8080; ask 10.0.2.15 8080
podman run --rm --pull=never box sh -c "$ASK; ask 10.88.0.2 80; ask 10.88.0.1 8080"
podman network create --disable-dns --subnet 10.90.0.0/24 apart; podman run --rm --pull=never --network apart box sh -c "$ASK"'; ip route; ask 10.88.0.2 80'
podman rm -f -t 0 web; podman network rm apart; ls /sys/class/net | xargs
podman network create named > id; podman run -d --name db --hostname db --network named --pull=never box sh -c "$SERVE" > id
podman run --rm --pull=never --network named --network-alias me box sh -c "$ASK; ask db 80"
podman rm -f -t 0 db; podman network rm named
`;
const PODMAN_NETWORK_OUTPUT = `10.88.0.2 10.88.0.1
by web
by web
by web
by web
apart
default via 10.90.0.1 dev eth0  metric 100 
10.90.0.0/24 dev eth0 scope link  src 10.90.0.2 
by web
web
apart
eth0 lo podman0 podman1
by db
db
named
`;

/** A user's: pasta, which copies the addresses of the machine, and slirp4netns. */
const PODMAN_PASTA = `${SERVER}podman run -d --name web --hostname web --pull=never -p 8080:80 box sh -c "$SERVE" > id
podman exec web ip -4 -o addr show eth0 | tr -s " " | cut -d " " -f 4; ask 127.0.0.1 8080; podman rm -f -t 0 web
`;
const PODMAN_PASTA_OUTPUT = "10.0.2.15/24\nby web\nweb\n";
const PODMAN_TUNNEL = `${SERVER}podman run -d --name web --hostname web --pull=never --network slirp4netns -p 8080:80 box sh -c "$SERVE" > id
podman exec web ip -4 -o addr show tap0 | tr -s " " | cut -d " " -f 4; ask 127.0.0.1 8080; podman rm -f -t 0 web
`;
const PODMAN_TUNNEL_OUTPUT = "10.0.2.100/24\nby web\nweb\n";

const fixtures = requireElfFixtures();
const rv64 = await compileEmulator(fs.readFileSync(fixtures.emulator));
const machine = await bootMachine(undefined, [], { rv64 });

/** Runs a shell script and returns what it printed; it must exit 0. */
async function run(as: Machine, script: string, env: readonly string[]): Promise<string> {
  const child = await spawn(as, ["sh", "-c", script], { path: "/bin/sh", env });
  const output = await drain(as, child.stdoutFd);
  assert.deepEqual(await wait(as, child.pid), { kind: "exited", code: 0 }, output);
  return output;
}

let started = performance.now();
const done = (what: string): void => {
  console.log(`  ok ${what} (${Math.round(performance.now() - started)} ms)`);
  started = performance.now();
};

try {
  const root = await asRoot(machine);
  await installRoot(root.shell, [
    ...alpineRoot(
      withPodman
        ? [
            ...new Set([
              ...RUNTIMES_ROOT,
              ...PODMAN_PACKAGES,
              ...NFT_PACKAGES,
              ...DEFAULT_NETWORK_PACKAGES,
              ...TUNNEL_PACKAGES
            ])
          ]
        : RUNTIMES_ROOT
    ),
    ...IMAGE
  ]);
  const install = await spawn(root, ["/bin/busybox", "--install", "-s"], { path: "/bin/busybox", env: ENV });
  await wait(root, install.pid);
  const ACCOUNTS = `grep -q ^user: /etc/passwd || echo 'user:x:1000:1000:user:/home/user:/bin/sh' >> /etc/passwd
grep -q ^user: /etc/group || echo 'user:x:1000:' >> /etc/group
echo user:100000:65536 | tee /etc/subuid > /etc/subgid
mkdir -p /root /var/tmp /var/user /home/user /run/user/1000; chmod 1777 /var/tmp; chown 1000:1000 /var/user /home/user /run/user/1000
chmod 700 /run/user/1000; mount --make-rshared /`;
  await run(root, ACCOUNTS, ENV);
  done("root unpacked: Alpine's programs that run containers, and an image of two layers");

  for (const runtime of ["crun", "runc"]) {
    const script = `B=/var/${runtime}; C=${runtime}; SPACE=trusted; SPEC=; MORE=\n${UNPACK}${RUN}umount rootfs`;
    assert.equal(await run(root, script, ENV), RUN_OUTPUT);
    done(`${runtime} runs the image on an overlay, for root`);
    const inside = `B=/var/user/${runtime}; C=${runtime}; SPACE=user; SPEC=--rootless; MORE=,userxattr\n${UNPACK}${RUN}`;
    await run(root, `cat > /var/inside <<'EOF'\n${inside}EOF`, ENV);
    assert.equal(await run(machine, "unshare -Urm sh /var/inside", USER_ENV), RUN_OUTPUT);
    done(`${runtime} runs the image on an overlay, for a user`);
  }

  if (withPodman) {
    assert.equal(await run(root, PODMAN, [...ENV, "HOME=/root"]), podmanOutput("20\npaused\n"));
    done("podman pulls the image, runs, enters, pauses, stops and builds, for root");
    assert.equal(await run(machine, PODMAN, USER_ENV), podmanOutput(""));
    done("and for a user with subordinate ids");
    assert.equal(await run(root, PODMAN_NETWORK, [...ENV, "HOME=/root"]), PODMAN_NETWORK_OUTPUT);
    done("its containers reach each other over a bridge, and a published port is open, for root");
    assert.equal(await run(machine, PODMAN_PASTA, USER_ENV), PODMAN_PASTA_OUTPUT);
    done("and through pasta, for a user");
    assert.equal(await run(machine, PODMAN_TUNNEL, USER_ENV), PODMAN_TUNNEL_OUTPUT);
    done("and through slirp4netns, for a user");
  }
} catch (failure) {
  throw await explain(machine, failure);
} finally {
  await shutdown(machine);
}
console.log("containers of Alpine Linux as packaged, of one OCI image");
