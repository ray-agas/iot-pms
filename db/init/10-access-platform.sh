#!/bin/sh
# Runs once, on an empty data volume (first start, or `bun run dev:reset volume --yes`): the Access Platform's
# non-superuser role, its database and its test database. This server is the Access Platform's alone; Bobobox PMS runs
# its own Postgres (bobobox-pms/docker-compose.yml, four-apps plan P6).
set -eu
psql -v ON_ERROR_STOP=1 --username postgres <<SQL
CREATE ROLE access_platform LOGIN PASSWORD '${ACCESS_PLATFORM_DB_PASSWORD}';
CREATE DATABASE access_platform OWNER access_platform;
CREATE DATABASE access_platform_test OWNER access_platform;
REVOKE ALL ON DATABASE access_platform FROM PUBLIC;
SQL
