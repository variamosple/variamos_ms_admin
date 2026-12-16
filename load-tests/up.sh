#!/usr/bin/env bash
# Starts the local load test environment of EV-92 on an internal Docker
# network (no request leaves the machine): a disposable PostgreSQL 18 with the
# schema of the frontend end-to-end tests, seven stand-in services that answer
# /health, and the admin image. Every value here is a throwaway made for this
# test; no production file is read. The admin runs as in production, so it
# needs every variable its start check requires there: the mail account and
# the GitHub App get stand-in values, of no use outside this network.
# Usage: up.sh <admin image> <keys dir> <VariaMosAdmin dir>
# CPUSET (optional, e.g. CPUSET=0,1) puts the database and the admin on these
# processors only, shared by both: CPUSET=0,1 is the size of the production
# server, which has 2 vCPU. Run k6 on the other processors.
set -euo pipefail
IMAGE=${1:?admin image}
KEYS=${2:?directory holding jwtRS256.key and jwtRS256.key.pub}
FRONT=${3:?VariaMosAdmin checkout, for tests/db}
NET=ev92-net
DB_PASSWORD=loadtest-only
PINNED=()
if [ -n "${CPUSET:-}" ]; then PINNED=(--cpuset-cpus "$CPUSET"); fi

docker network create --internal $NET >/dev/null
docker run -d --rm --name ev92-pg --network $NET "${PINNED[@]}" \
  -e POSTGRES_USER=variamos_admin -e POSTGRES_PASSWORD=$DB_PASSWORD -e POSTGRES_DB=VariamosDB \
  postgres:18.7-trixie@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328 >/dev/null
# Over TCP: the server of the first start, that creates the database, only
# listens on its socket, then stops; waiting for it plus two seconds was too
# short on PostgreSQL 18
until docker exec ev92-pg pg_isready -q -h 127.0.0.1 -U variamos_admin -d VariamosDB; do sleep 1; done
psql_in() { docker exec -i "$@" ev92-pg psql -q -U variamos_admin -d VariamosDB -v ON_ERROR_STOP=1; }
psql_in < "$FRONT/tests/db/VariamosDB.sql" >/dev/null
psql_in -e PGOPTIONS="-c search_path=variamos,public" < "$FRONT/tests/db/config.sql" >/dev/null
# The database says it is a test one: in production mode, the admin refuses
# a database that does not say what it is (ADM-N56)
psql_in -c "ALTER DATABASE \"VariamosDB\" SET variamos.environment = 'test'" >/dev/null

# Stand-ins for the monitored services: the admin lists them through Docker
# and checks their /health every 30 s, as in production
SERVICES="variamos_ms_languages vms_projects variamos_ms_notifications semantic_translator vms_domain_application vms_requirements_autocomplete variamos_ms_metrics"
for name in $SERVICES; do
  host=${name//_/-}
  docker run -d --rm --name "ev92-$host" --network $NET --network-alias "$host" \
    --label variamos.service.monitored=true \
    --label "variamos.service.name=$name" \
    --label "com.docker.compose.service=$host" \
    --label variamos.service.internal-port=8080 \
    --label variamos.service.health-path=/health \
    busybox:1.36 sh -c 'mkdir -p /www && echo "{\"status\":\"UP\"}" > /www/health && httpd -f -p 8080 -h /www' >/dev/null
done

# The private key of the GitHub App, read from its file as in production
# (EV-14): a throwaway RSA key made at each start, in a private directory
# outside the repository, mounted read only and removed when this script
# ends. The admin reads it once while it starts, before /health answers UP;
# a docker restart of ev92-admin would no longer find it: run up.sh again.
GITHUB_KEY_DIR=$(mktemp -d)
trap 'rm -rf "$GITHUB_KEY_DIR"' EXIT
(umask 077 && openssl genrsa -out "$GITHUB_KEY_DIR/github-app.pem" 2048 2>/dev/null)

# Without --rm: if the admin refuses to start, its log must outlive it
docker run -d --name ev92-admin --network $NET "${PINNED[@]}" \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "$KEYS/jwtRS256.key:/keys/jwtRS256.key:ro" \
  -v "$KEYS/jwtRS256.key.pub:/keys/jwtRS256.key.pub:ro" \
  -v "$GITHUB_KEY_DIR/github-app.pem:/github/github-app.pem:ro" \
  --label variamos.service.monitored=true \
  --label variamos.service.name=variamos_ms_admin \
  --label com.docker.compose.service=ev92-admin \
  --label variamos.service.internal-port=4000 \
  --label variamos.service.health-path=/health \
  -e NODE_ENV=production -e PORT=4000 \
  -e DB_HOST=ev92-pg -e DB_PORT=5432 -e DB_USER=variamos_admin \
  -e DB_PASSWORD=$DB_PASSWORD -e DB_DATABASE=VariamosDB -e DB_SCHEMA=variamos -e DB_SSL=false \
  -e VARIAMOS_PRIVATE_KEY_PATH=/keys/jwtRS256.key -e VARIAMOS_PUBLIC_KEY_PATH=/keys/jwtRS256.key.pub \
  -e COOKIE_SECRET=loadtest-only-cookie-secret -e COOKIE_PATH=/ -e COOKIE_EXP_IN_MS=1200000 \
  -e SECURE_COOKIE=false -e CORS_ALLOWED_ORIGINS=http://localhost:3000 \
  -e DOCKER_SOCKET_PATH=/var/run/docker.sock \
  -e GITHUB_MANAGED_REPOS=loadtest/repo-1,loadtest/repo-2,loadtest/repo-3 \
  -e NOTIFICATION_SERVICE_URL=http://ev92-notifications-absent:3005 \
  -e NOTIFICATION_INTERNAL_TOKEN=loadtest-only-token \
  -e SMTP_HOST=ev92-smtp-absent -e SMTP_USER=loadtest-only \
  -e SMTP_PASSWORD=loadtest-only-smtp-password \
  -e GITHUB_APP_ID=1 -e GITHUB_PRIVATE_KEY_PATH=/github/github-app.pem \
  --user root \
  "$IMAGE" >/dev/null

# Ready once /health answers UP (database and session signing). An admin
# that stops, or is not UP in time, ends the script with its log instead of
# a wait without end; the log names the variables at fault, not their values
TIMEOUT=${TIMEOUT:-180}
for ((waited = 0; ; waited++)); do
  # Read whole, then matched: grep -q in a pipe may close it before wget
  # ends, which pipefail would count as a failure
  health=$(docker exec ev92-admin wget -q -O - http://127.0.0.1:4000/health \
    2>/dev/null || true)
  case $health in '{"status":"UP"'*) break ;; esac
  running=$(docker inspect -f '{{.State.Running}}' ev92-admin 2>/dev/null || true)
  if [ "$running" != true ] || [ "$waited" -ge "$TIMEOUT" ]; then
    docker logs --tail 40 ev92-admin >&2 || true
    if [ "$running" != true ]; then
      echo "ev92-admin stopped before /health answered UP (log above)" >&2
    else
      echo "ev92-admin not UP after $TIMEOUT s (log above)" >&2
    fi
    echo "clean up with: bash load-tests/down.sh" >&2
    exit 1
  fi
  sleep 1
done
echo "started: ev92-admin (migrations applied, /health UP), ev92-pg, $(echo "$SERVICES" | wc -w) stand-in services"
