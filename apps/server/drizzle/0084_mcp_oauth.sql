CREATE TABLE "mcp_oauth_client" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"redirect_uris" text[] NOT NULL,
	"auth_method" text NOT NULL,
	"secret_hash" text,
	"created_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mcp_oauth_grant" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"user_id" text,
	"resource" text NOT NULL,
	"scope" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"state" text,
	"code_challenge" text NOT NULL,
	"request_hash" text,
	"code_hash" text,
	"created_at" timestamp NOT NULL,
	"expires_at" timestamp NOT NULL,
	"authorized_at" timestamp,
	"revoked_at" timestamp,
	"last_used_at" timestamp,
	"window_started_at" timestamp,
	"window_requests" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mcp_oauth_token" (
	"refresh_hash" text PRIMARY KEY NOT NULL,
	"grant_id" text NOT NULL,
	"access_hash" text NOT NULL,
	"scope" text NOT NULL,
	"access_expires_at" timestamp NOT NULL,
	"rotated_at" timestamp
);
--> statement-breakpoint
ALTER TABLE "mcp_oauth_grant" ADD CONSTRAINT "mcp_oauth_grant_client_id_mcp_oauth_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."mcp_oauth_client"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_oauth_grant" ADD CONSTRAINT "mcp_oauth_grant_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_oauth_token" ADD CONSTRAINT "mcp_oauth_token_grant_id_mcp_oauth_grant_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."mcp_oauth_grant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_oauth_grant_request_hash_idx" ON "mcp_oauth_grant" USING btree ("request_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_oauth_grant_code_hash_idx" ON "mcp_oauth_grant" USING btree ("code_hash");--> statement-breakpoint
CREATE INDEX "mcp_oauth_grant_user_idx" ON "mcp_oauth_grant" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "mcp_oauth_grant_client_idx" ON "mcp_oauth_grant" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "mcp_oauth_grant_expiry_idx" ON "mcp_oauth_grant" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_oauth_token_access_hash_idx" ON "mcp_oauth_token" USING btree ("access_hash");--> statement-breakpoint
CREATE INDEX "mcp_oauth_token_grant_idx" ON "mcp_oauth_token" USING btree ("grant_id");--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'media_runtime') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON mcp_oauth_client, mcp_oauth_grant, mcp_oauth_token TO media_runtime;
  END IF;
END;
$$;
