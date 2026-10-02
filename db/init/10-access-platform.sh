#!/bin/sh
# Runs once, on an empty data volume (first start, or `bun run dev:reset volume --yes`). One server, one database and
# one non-superuser role per app: the Access Platform always; Bobobox PMS when BOBOBOX_PMS_DB_PASSWORD is set in .env.
# Each app's test database is created next to it.
set -eu
psql -v ON_ERROR_STOP=1 --username postgres <<SQL
CREATE ROLE access_platform LOGIN PASSWORD '${ACCESS_PLATFORM_DB_PASSWORD}';
CREATE DATABASE access_platform OWNER access_platform;
CREATE DATABASE access_platform_test OWNER access_platform;
REVOKE ALL ON DATABASE access_platform FROM PUBLIC;
SQL
if [ -n "${BOBOBOX_PMS_DB_PASSWORD:-}" ]; then
psql -v ON_ERROR_STOP=1 --username postgres <<SQL
CREATE ROLE bobobox_pms LOGIN PASSWORD '${BOBOBOX_PMS_DB_PASSWORD}';
CREATE DATABASE bobobox_pms OWNER bobobox_pms;
CREATE DATABASE bobobox_pms_test OWNER bobobox_pms;
REVOKE ALL ON DATABASE bobobox_pms FROM PUBLIC;
SQL
fi
