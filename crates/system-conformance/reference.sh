#!/bin/sh
# Runs the differential test against real Linux in the environment the virtual kernel models:
# user 1000:1000 with no supplementary groups, the scratch directory on tmpfs, and the default
# Unix datagram queue of a fresh network namespace. The runner checks these and refuses to
# compare anywhere else. The net.core socket buffer sysctls are global, so the host must keep
# the Linux defaults (212992); CI sets them before calling this.
#
# Usage: crates/system-conformance/reference.sh [extra cargo test arguments]
# CONTAINER_ENGINE picks podman or docker; the default is whichever is installed.
set -eu

root=$(cd "$(dirname "$0")/../.." && pwd)
engine=${CONTAINER_ENGINE:-$(command -v podman || command -v docker || true)}
if [ -z "$engine" ]; then
  echo "reference.sh: needs podman or docker" >&2
  exit 1
fi
image=docker.io/library/rust:1.97.1-slim-bookworm@sha256:2775a09d208ff0d7c1f50490c45b62db929e87ba1dcbc3f2132ac71a704bcdd3

exec "$engine" run --rm \
  --user 1000:1000 \
  --sysctl net.unix.max_dgram_qlen=10 \
  --tmpfs /tmp:rw,exec,mode=1777,size=3g \
  -v "$root":/src:ro -w /src \
  -e HOME=/tmp/home -e CARGO_HOME=/tmp/cargo -e CARGO_TARGET_DIR=/tmp/target \
  -e RUSTUP_TOOLCHAIN=1.97.1 \
  "$image" cargo test -p system-conformance --locked "$@"
