-- Undoes ../0017_signing_keys.sql. Kept in this folder on purpose: the image
-- build and CI concatenate ../*.sql and run it on every boot, and this file
-- must never be part of that. Drizzle does not run down migrations either,
-- so apply it by hand: psql "$DATABASE_URL" -f down/0017_signing_keys.sql
--
-- Every signing key is lost, so every token they signed stops verifying.
DROP TABLE IF EXISTS "signing_keys";

-- Where db:migrate keeps its journal, forget that 0017 ran so it applies
-- again later. Production has no journal: there this does nothing.
DO $$
BEGIN
  IF to_regclass('drizzle.__drizzle_migrations') IS NOT NULL THEN
    DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1797150072995;
  END IF;
END $$;
