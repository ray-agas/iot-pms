-- The Access Platform's database objects get its name (2026-10-01). Databases created before then carry the old
-- prefix below; newer ones are created with the new names by 0006–0012, and this does nothing there.
DO $$
DECLARE
  old_prefix constant text := 'x' || '3_';
  r record;
BEGIN
  IF to_regclass('public.' || old_prefix || 'events') IS NULL THEN
    RETURN;
  END IF;
  -- The append-only guard is recreated under the new names after this block.
  EXECUTE format('DROP TRIGGER %I ON %I', old_prefix || 'events_no_change', old_prefix || 'events');
  EXECUTE format('DROP TRIGGER %I ON %I', old_prefix || 'events_no_truncate', old_prefix || 'events');
  EXECUTE format('DROP FUNCTION %I()', old_prefix || 'events_append_only');
  -- Constraints first (renaming a primary key or unique constraint renames its index too), then tables, indexes, sequences.
  FOR r IN SELECT c.conname, t.relname FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
           WHERE n.nspname = 'public' AND position(old_prefix IN c.conname) > 0 LOOP
    EXECUTE format('ALTER TABLE %I RENAME CONSTRAINT %I TO %I', r.relname, r.conname,
      replace(replace(r.conname, old_prefix || 'access_points', 'access_points'), old_prefix, 'access_'));
  END LOOP;
  FOR r IN SELECT c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind IN ('r', 'i', 'S') AND position(old_prefix IN c.relname) > 0
           ORDER BY CASE c.relkind WHEN 'r' THEN 0 ELSE 1 END LOOP
    EXECUTE format('ALTER %s %I RENAME TO %I', CASE r.relkind WHEN 'r' THEN 'TABLE' WHEN 'i' THEN 'INDEX' ELSE 'SEQUENCE' END, r.relname,
      replace(replace(r.relname, old_prefix || 'access_points', 'access_points'), old_prefix, 'access_'));
  END LOOP;
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION access_events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'access_events is append-only'; END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'access_events_no_change') THEN
    CREATE TRIGGER access_events_no_change BEFORE UPDATE OR DELETE ON "access_events" FOR EACH ROW EXECUTE FUNCTION access_events_append_only();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'access_events_no_truncate') THEN
    CREATE TRIGGER access_events_no_truncate BEFORE TRUNCATE ON "access_events" FOR EACH STATEMENT EXECUTE FUNCTION access_events_append_only();
  END IF;
END $$;
