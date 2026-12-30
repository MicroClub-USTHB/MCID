-- Undoes ../0018_clients_and_redirect_uris.sql. Run by hand; down migrations
-- are excluded from the production migration glob and Drizzle does not run them.
-- This drops all new client records, including clients created after deployment.
-- projects.redirect_uri remains untouched and continues to back the legacy flow.
DROP TABLE IF EXISTS "client_redirect_uris";
DROP TABLE IF EXISTS "clients";

-- Recreate the unused legacy table so the pre-0018 schema is restored.
CREATE TABLE IF NOT EXISTS "oauth_clients" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_id" varchar(255) NOT NULL,
	"client_secret" varchar(255) NOT NULL,
	"name" varchar(255) NOT NULL,
	"redirect_uris" text[] NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "oauth_clients_client_id_unique" UNIQUE("client_id")
);

DO $$
BEGIN
	IF to_regclass('drizzle.__drizzle_migrations') IS NOT NULL THEN
		DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1797790412923;
	END IF;
END $$;
