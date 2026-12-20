#!/usr/bin/env bash
set -euo pipefail

runtime="${CONTAINER_RUNTIME:-podman}"
image="docker.io/library/postgres@sha256:2d2b8998d31037bf721cfdf764d76ba74171b4fab3431b7f72c27c56ddbdf9e3"
container="nuriteo-prj-rt-${RANDOM}"
port="${NURITEO_TEST_DATABASE_PORT:-55479}"
fixture_dir="$(mktemp -d "${TMPDIR:-/tmp}/nuriteo-prj-rt.XXXXXX")"
database_password="$(openssl rand -hex 24)"
test_name="${NURITEO_PROJECT_REALTIME_TEST_NAME:-realtime_room_is_session_bound_role_checked_and_limited}"

cleanup() {
  "$runtime" rm --force "$container" >/dev/null 2>&1 || true
  rm -rf "$fixture_dir"
}
trap cleanup EXIT

openssl req -x509 -newkey rsa:2048 -nodes -days 2 \
  -subj '/CN=Nuriteo Project Realtime Test CA' \
  -addext 'basicConstraints=critical,CA:TRUE' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$fixture_dir/ca.key" -out "$fixture_dir/ca.crt" >/dev/null 2>&1
openssl req -newkey rsa:2048 -nodes -subj '/CN=localhost' \
  -keyout "$fixture_dir/server.key" -out "$fixture_dir/server.csr" >/dev/null 2>&1
printf '%s\n' \
  'subjectAltName=DNS:localhost,IP:127.0.0.1' \
  'extendedKeyUsage=serverAuth' \
  'basicConstraints=critical,CA:FALSE' >"$fixture_dir/server.ext"
openssl x509 -req -days 2 -in "$fixture_dir/server.csr" \
  -CA "$fixture_dir/ca.crt" -CAkey "$fixture_dir/ca.key" -CAcreateserial \
  -extfile "$fixture_dir/server.ext" -out "$fixture_dir/server.crt" >/dev/null 2>&1

"$runtime" run --detach --name "$container" \
  --publish "127.0.0.1:${port}:5432" \
  --env POSTGRES_DB=nuriteo --env POSTGRES_USER=nuriteo \
  --env POSTGRES_PASSWORD="$database_password" "$image" >/dev/null
for _ in $(seq 1 60); do
  "$runtime" exec "$container" pg_isready -U nuriteo -d nuriteo >/dev/null 2>&1 && break
  sleep 1
done
"$runtime" exec "$container" pg_isready -U nuriteo -d nuriteo >/dev/null
"$runtime" cp "$fixture_dir/server.crt" "$container:/var/lib/postgresql/server.crt"
"$runtime" cp "$fixture_dir/server.key" "$container:/var/lib/postgresql/server.key"
"$runtime" exec --user root "$container" chown postgres:postgres \
  /var/lib/postgresql/server.crt /var/lib/postgresql/server.key
"$runtime" exec --user root "$container" chmod 600 /var/lib/postgresql/server.key
"$runtime" exec "$container" psql -v ON_ERROR_STOP=1 -U nuriteo -d nuriteo \
  -c "ALTER SYSTEM SET ssl = 'on'" \
  -c "ALTER SYSTEM SET ssl_cert_file = '/var/lib/postgresql/server.crt'" \
  -c "ALTER SYSTEM SET ssl_key_file = '/var/lib/postgresql/server.key'" >/dev/null
"$runtime" restart "$container" >/dev/null
for _ in $(seq 1 60); do
  "$runtime" exec "$container" pg_isready -U nuriteo -d nuriteo >/dev/null 2>&1 && break
  sleep 1
done

export NURITEO_TEST_DATABASE_URL="postgres://nuriteo:${database_password}@localhost:${port}/nuriteo"
export NURITEO_TEST_DATABASE_CA="$fixture_dir/ca.crt"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/private/tmp/nuriteo-prj-rt-target}"

if [ "${1:-}" != browser ]; then
  cargo test -p nuriteo-server --test project_realtime_ws \
    "$test_name" \
    -- --ignored --exact --nocapture
  exit
fi

# Two browsers against a real Core: the fixture test serves the router and
# writes its port and Session cookies; the Playwright test drives the page.
repository_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../../.." && pwd)"
export NURITEO_REALTIME_PAGE_PORT="${NURITEO_REALTIME_PAGE_PORT:-47391}"
export NURITEO_REALTIME_PAGE_ORIGIN="http://localhost:${NURITEO_REALTIME_PAGE_PORT}"
export NURITEO_REALTIME_FIXTURE_OUT="$fixture_dir/realtime-fixture.json"
cargo test -p nuriteo-server --test project_realtime_ws realtime_browser_fixture_server \
  -- --ignored --exact --nocapture &
server=$!
for _ in $(seq 1 1800); do
  [ -f "$NURITEO_REALTIME_FIXTURE_OUT" ] && break
  kill -0 "$server" 2>/dev/null || { wait "$server"; exit 1; }
  sleep 1
done
status=0
# NURITEO_REALTIME_BROWSER_COMMAND replaces the Playwright test, e.g. to drive a
# running Web against this Core.
browser_command="${NURITEO_REALTIME_BROWSER_COMMAND:-node --experimental-strip-types test/studio/realtime-collaboration-browser.test.ts}"
(cd "$repository_root/apps/web" && eval "$browser_command") || status=$?
touch "$fixture_dir/realtime-fixture.done"
wait "$server" || true
exit "$status"
