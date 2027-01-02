/** systemd of Debian 13 as the root of a container, and what is set up in it before its first boot. */
import { debianSystemdRoot } from "../../../tooling/elf/debian.ts";
import type { RootEntry } from "../../../tooling/elf/toolchain.ts";

/** Manual pages and the like, and what no program here reads. */
const LEFT_OUT =
  /^usr\/share\/(man|doc|info|lintian|common-licenses|locale|perl|zoneinfo)(\/|$)|python3|\/gconv\/|hwdb/u;

/** The files of the packages. Needs the `xz` program to unpack them. */
export const systemdEntries = (): RootEntry[] => debianSystemdRoot().filter((entry) => !LEFT_OUT.test(entry.path));

/**
 * A container has no devices to follow, so udev is masked as container images mask it, and no
 * terminal to ask for a name on, so the machine has its id before the first boot.
 */
export const PREPARE_SYSTEMD = `set -e
systemd-machine-id-setup > /dev/null 2>&1
ln -sf /dev/null /etc/systemd/system/systemd-udevd.service
ln -sf /usr/lib/systemd/system/multi-user.target /etc/systemd/system/default.target
mkdir -p /run /var/log/journal /etc/systemd/system/multi-user.target.wants
cat > /etc/systemd/system/hello.service <<'X'
[Unit]
Description=says hello
[Service]
ExecStart=/bin/sh -c 'echo hello from a unit; exec sleep 1000'
DynamicUser=yes
MemoryMax=64M
[Install]
WantedBy=multi-user.target
X
ln -sf ../hello.service /etc/systemd/system/multi-user.target.wants/hello.service
cat > /etc/systemd/system/bell.timer <<'X'
[Timer]
OnActiveSec=1
AccuracySec=100ms
X
cat > /etc/systemd/system/bell.service <<'X'
[Service]
Type=oneshot
ExecStart=/bin/echo the bell rang
X
cat > /etc/systemd/system/asked.socket <<'X'
[Socket]
ListenStream=/run/asked
Accept=yes
X
cat > /etc/systemd/system/asked@.service <<'X'
[Service]
ExecStart=/bin/cat /etc/hostname
StandardOutput=socket
X
echo box > /etc/hostname
`;
