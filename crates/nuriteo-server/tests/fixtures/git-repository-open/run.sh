#!/usr/bin/env bash
# Opens repository URLs as new Projects (issue #3) against pinned PostgreSQL
# and RustFS. The Git remote is a local repository, so no Git server is needed.
set -euo pipefail
umask 077

runtime="${CONTAINER_RUNTIME:-podman}"
postgres_image='docker.io/library/postgres@sha256:2d2b8998d31037bf721cfdf764d76ba74171b4fab3431b7f72c27c56ddbdf9e3'
rustfs_image='docker.io/rustfs/rustfs@sha256:42edb61d588775f9431ff436216d14392d2234d4eb2ed68321569fbf7245b36b'
free_port() {
  node -e "const n=require('net').createServer();n.listen(0,'127.0.0.1',()=>{console.log(n.address().port);n.close()})"
}
postgres_port="${NURITEO_TEST_DATABASE_PORT:-$(free_port)}"
rustfs_port="${NURITEO_TEST_S3_PORT:-$(free_port)}"
fixture_dir="$(mktemp -d "${TMPDIR:-/tmp}/nuriteo-git-open.XXXXXX")"
postgres_container="nuriteo-git-open-postgres-${RANDOM}"
rustfs_container="nuriteo-git-open-rustfs-${RANDOM}"

cleanup() {
  "$runtime" rm --force "$postgres_container" >/dev/null 2>&1 || true
  "$runtime" rm --force "$rustfs_container" >/dev/null 2>&1 || true
  rm -rf -- "$fixture_dir"
}
trap cleanup EXIT INT TERM

command -v "$runtime" >/dev/null

mkdir -p "$fixture_dir/postgres" "$fixture_dir/rustfs"
make_service_cert() {
  local directory="$1" common_name="$2" certificate="$3" key="$4"
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=${common_name} CA" \
    -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
    -keyout "$directory/ca.key" -out "$directory/ca.crt" >/dev/null 2>&1
  openssl req -newkey rsa:2048 -nodes -subj '/CN=localhost' \
    -keyout "$directory/$key" -out "$directory/server.csr" >/dev/null 2>&1
  printf '%s\n' 'subjectAltName=DNS:localhost,IP:127.0.0.1' \
    'basicConstraints=critical,CA:FALSE' 'extendedKeyUsage=serverAuth' >"$directory/server.ext"
  openssl x509 -req -days 2 -in "$directory/server.csr" -CA "$directory/ca.crt" \
    -CAkey "$directory/ca.key" -CAcreateserial -extfile "$directory/server.ext" \
    -out "$directory/$certificate" >/dev/null 2>&1
}
make_service_cert "$fixture_dir/postgres" 'Nuriteo GIT-002 PostgreSQL' server.crt server.key
make_service_cert "$fixture_dir/rustfs" 'Nuriteo GIT-002 RustFS' rustfs_cert.pem rustfs_key.pem

"$runtime" run --detach --name "$postgres_container" --publish "127.0.0.1:${postgres_port}:5432" \
  --env POSTGRES_DB=nuriteo --env POSTGRES_USER=nuriteo --env POSTGRES_PASSWORD=git002-password \
  "$postgres_image" >/dev/null
for _ in $(seq 1 60); do "$runtime" exec "$postgres_container" pg_isready -U nuriteo -d nuriteo >/dev/null 2>&1 && break; sleep 1; done
"$runtime" cp "$fixture_dir/postgres/server.crt" "$postgres_container:/var/lib/postgresql/server.crt"
"$runtime" cp "$fixture_dir/postgres/server.key" "$postgres_container:/var/lib/postgresql/server.key"
"$runtime" exec --user root "$postgres_container" chown postgres:postgres /var/lib/postgresql/server.crt /var/lib/postgresql/server.key
"$runtime" exec --user root "$postgres_container" chmod 600 /var/lib/postgresql/server.key
"$runtime" exec "$postgres_container" psql -v ON_ERROR_STOP=1 -U nuriteo -d nuriteo \
  -c "ALTER SYSTEM SET ssl='on'" -c "ALTER SYSTEM SET ssl_cert_file='/var/lib/postgresql/server.crt'" \
  -c "ALTER SYSTEM SET ssl_key_file='/var/lib/postgresql/server.key'" >/dev/null
"$runtime" restart "$postgres_container" >/dev/null
for _ in $(seq 1 60); do "$runtime" exec "$postgres_container" pg_isready -U nuriteo -d nuriteo >/dev/null 2>&1 && break; sleep 1; done

"$runtime" run --detach --name "$rustfs_container" --publish "127.0.0.1:${rustfs_port}:9000" \
  --volume "$fixture_dir/rustfs:/certs:ro" --env RUSTFS_TLS_PATH=/certs \
  --env RUSTFS_ACCESS_KEY=integration-access --env RUSTFS_SECRET_KEY=integration-secret-0123456789 \
  "$rustfs_image" >/dev/null
for _ in $(seq 1 60); do curl --fail --silent --cacert "$fixture_dir/rustfs/ca.crt" "https://127.0.0.1:${rustfs_port}/health" >/dev/null 2>&1 && break; sleep 1; done

NURITEO_TEST_DATABASE_URL="postgres://nuriteo:git002-password@localhost:${postgres_port}/nuriteo" \
NURITEO_TEST_DATABASE_CA="$fixture_dir/postgres/ca.crt" \
NURITEO_TEST_S3_ENDPOINT="https://127.0.0.1:${rustfs_port}" \
NURITEO_TEST_S3_CA_FILE="$fixture_dir/rustfs/ca.crt" \
CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/private/tmp/nuriteo-git-open-target}" \
cargo test -p nuriteo-server --lib \
  git_operations::tests::repository_open_fixture::repository_urls_open_as_new_projects \
  -- --ignored --exact --nocapture

echo 'Git repository open fixture: PASS'
