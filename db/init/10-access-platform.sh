#!/bin/sh
# Runs once, on an empty data volume. Creates the Access Platform database and its own non-superuser role.
# Bobobox AU will get its own database and role the same way (see db/README.md).
set -eu
psql -v ON_ERROR_STOP=1 --username postgres <<SQL
CREATE ROLE access_platform LOGIN PASSWORD '${ACCESS_PLATFORM_DB_PASSWORD}';
CREATE DATABASE access_platform OWNER access_platform;
REVOKE ALL ON DATABASE access_platform FROM PUBLIC;
SQL
