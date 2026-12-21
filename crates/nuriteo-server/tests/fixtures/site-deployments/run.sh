#!/usr/bin/env bash
set -euo pipefail

fixture_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export RUST_MIN_STACK="${RUST_MIN_STACK:-8388608}"
SAVE_FIXTURE_LABEL=SITE-DEPLOY \
SAVE_TEST_NAME=site_deployment::site_deployments_upload_serve_rollback_and_isolate \
SAVE_TEST_TARGET=single_put_save \
SAVE_TEST_DESCRIPTION="Static site deployment upload, serving, rollback, limits and provider assertions" \
CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/private/tmp/nuriteo-site-deploy-target}" \
exec "$fixture_dir/../single-put-save/run.sh"
