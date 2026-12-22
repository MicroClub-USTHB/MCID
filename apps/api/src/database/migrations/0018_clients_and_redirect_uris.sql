CREATE TABLE IF NOT EXISTS "clients" (
	"client_id" varchar(255) PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"name" varchar(255) NOT NULL,
	"kind" varchar(16) NOT NULL,
	"auth_method" varchar(32) NOT NULL,
	"secret_hash" varchar(255),
	"secret_prefix" varchar(64),
	"secret_created_at" timestamp with time zone,
	"secret_last_used_at" timestamp with time zone,
	"post_logout_redirect_uris" text[] DEFAULT '{}' NOT NULL,
	"backchannel_logout_uri" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clients_kind_check" CHECK ("kind" in ('web', 'spa', 'native', 'service')),
	CONSTRAINT "clients_auth_method_check" CHECK (("kind" in ('web', 'service') and "auth_method" = 'client_secret_basic') or ("kind" in ('spa', 'native') and "auth_method" = 'none')),
	CONSTRAINT "clients_secret_check" CHECK (("auth_method" = 'none' and "secret_hash" is null and "secret_prefix" is null and "secret_created_at" is null) or ("auth_method" = 'client_secret_basic' and "secret_hash" is not null and "secret_created_at" is not null))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "client_redirect_uris" (
	"client_id" varchar(255) NOT NULL,
	"uri" text NOT NULL,
	CONSTRAINT "client_redirect_uris_client_id_uri_pk" PRIMARY KEY("client_id", "uri")
);
--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'clients_project_id_projects_id_fk' AND conrelid = 'public.clients'::regclass) THEN
		ALTER TABLE "clients" ADD CONSTRAINT "clients_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'client_redirect_uris_client_id_clients_client_id_fk' AND conrelid = 'public.client_redirect_uris'::regclass) THEN
		ALTER TABLE "client_redirect_uris" ADD CONSTRAINT "client_redirect_uris_client_id_clients_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("client_id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "clients_project_id_idx" ON "clients" USING btree ("project_id");
--> statement-breakpoint
DROP TABLE IF EXISTS "oauth_clients";
--> statement-breakpoint
WITH inserted_clients AS (
	INSERT INTO "clients" ("client_id", "project_id", "name", "kind", "auth_method", "secret_hash", "secret_prefix", "secret_created_at", "is_active", "created_at", "updated_at")
	SELECT p."id"::text, p."id", p."name", 'web', 'client_secret_basic', p."api_key_hash", p."api_key_prefix", p."api_key_created_at", p."is_active", p."created_at", p."updated_at"
	FROM "projects" p
	ON CONFLICT ("client_id") DO NOTHING
	RETURNING "client_id", "project_id"
)
INSERT INTO "client_redirect_uris" ("client_id", "uri")
SELECT DISTINCT created."client_id", btrim(uri.value)
FROM inserted_clients created
JOIN "projects" p ON p."id" = created."project_id"
CROSS JOIN LATERAL regexp_split_to_table(COALESCE(p."redirect_uri", ''), ',') AS uri(value)
WHERE btrim(uri.value) <> ''
ON CONFLICT ("client_id", "uri") DO NOTHING;
