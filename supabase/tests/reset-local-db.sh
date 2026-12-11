#!/usr/bin/env bash
# Rebuilds the local test database from scratch: Supabase stand-ins, then every migration in order.
# Requires a local PostgreSQL 16 with pgvector. Connection: TEST_DATABASE_URL's server (default localhost).
set -euo pipefail
cd "$(dirname "$0")/../.."
ADMIN_URL="${TEST_DATABASE_ADMIN_URL:-postgres://postgres:postgres@localhost:5432/postgres}"
DB_NAME="${TEST_DATABASE_NAME:-vensaos_test}"
DB_URL="${ADMIN_URL%/*}/${DB_NAME}"
psql "$ADMIN_URL" -qX -v ON_ERROR_STOP=1 -c "drop database if exists ${DB_NAME} with (force);" -c "create database ${DB_NAME};" >/dev/null
psql "$DB_URL" -qX -v ON_ERROR_STOP=1 -f supabase/tests/local-supabase-stub.sql >/dev/null
for migration in supabase/migrations/*.sql; do
  psql "$DB_URL" -qX -v ON_ERROR_STOP=1 -f "$migration" >/dev/null || { echo "Migration failed: $migration" >&2; exit 1; }
done
echo "Local test database ready: ${DB_URL}"
