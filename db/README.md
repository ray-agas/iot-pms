# Database

Postgres 17 on Docker (Colima), `docker-compose.yml` at the repo root.

- Start: `colima start` (once per boot), then `docker compose up -d db`.
- The app connects with `DATABASE_URL` (in `.env`, as role `access_platform`, database `access_platform`).
- The schema is Drizzle ORM (`src/server/storage/schema.ts`). To change it: edit `schema.ts`, run `bun run db:generate` (writes SQL into `db/migrations/`), and review that SQL before committing it.
- Migrations run automatically when the app opens the database, and with `bun run db:migrate`. Drizzle records them in `drizzle.__drizzle_migrations`.
- `bunx drizzle-kit check` checks the migration files for consistency. Tests use PGlite with the same migrations (`tests/helpers/db.ts`).
- `db/init/*.sh` runs only when the data volume is empty.

## Only the Access Platform

This server holds the Access Platform's databases only. Bobobox PMS runs its own Postgres (`bobobox-pms/docker-compose.yml`,
127.0.0.1:5433), so resetting this one never touches the PMS (four-apps plan P6, 2026-10-05).

## Reset (deletes all data)

`docker compose down -v`, then `docker compose up -d db`.
