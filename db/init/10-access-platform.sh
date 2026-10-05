#!/bin/sh
# Runs once, on an empty data volume (first start, or `bun run dev:reset volume --yes`): the Access Platform's
# non-superuser role, its database and its test database. This server is the Access Platform's alone; Bobobox PMS runs
# its own Postgres (bobobox-pms/docker-compose.yml, four-apps plan P6).
set -eu
# The account's password is the one in DATABASE_URL (postgres://<user>:<password>@host:port/<database>), so the app and
# the database never disagree (user, 2026-10-06: no copy of it). Letters, digits and - . _ ~ only (a URL never escapes them).
password=$(printf '%s' "${DATABASE_URL:-}" | sed -nE 's#^postgres(ql)?://[A-Za-z0-9_]+:([A-Za-z0-9._~-]+)@[A-Za-z0-9.:-]+/[A-Za-z0-9_]+([?].*)?$#\2#p')
[ -n "$password" ] || { echo "DATABASE_URL must be postgres://<user>:<password>@<host>:<port>/<database>, the password in letters, digits and - . _ ~ only" >&2; exit 1; }
psql -v ON_ERROR_STOP=1 --username postgres <<SQL
CREATE ROLE access_platform LOGIN PASSWORD '${password}';
CREATE DATABASE access_platform OWNER access_platform;
CREATE DATABASE access_platform_test OWNER access_platform;
REVOKE ALL ON DATABASE access_platform FROM PUBLIC;
SQL
