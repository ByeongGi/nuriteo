#!/usr/bin/env bash
set -euo pipefail

fixture_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export RUST_MIN_STACK="${RUST_MIN_STACK:-8388608}"
SAVE_FIXTURE_LABEL=PRJ-SHARE \
SAVE_TEST_NAME=sharing::project_duplicates_and_share_links_enforce_access \
SAVE_TEST_TARGET=single_put_save \
SAVE_TEST_DESCRIPTION="Project duplicate and read-only share link access assertions" \
CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/private/tmp/nuriteo-prj-share-target}" \
exec "$fixture_dir/../single-put-save/run.sh"
