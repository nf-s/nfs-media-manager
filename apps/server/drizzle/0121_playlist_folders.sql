CREATE TABLE "playlist_folder" (
	"id" text PRIMARY KEY NOT NULL,
	"library" text NOT NULL,
	"name" text NOT NULL,
	"parent_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "playlist_folder_library_check" CHECK ("playlist_folder"."library" in ('albums','tracks','films','subscriptions','mixes')),
	CONSTRAINT "playlist_folder_name_check" CHECK (char_length(btrim("playlist_folder"."name")) between 1 and 200),
	CONSTRAINT "playlist_folder_parent_check" CHECK ("playlist_folder"."id" <> "playlist_folder"."parent_id")
);
--> statement-breakpoint
CREATE TABLE "playlist_folder_member" (
	"library" text NOT NULL,
	"folder_id" text NOT NULL,
	"playlist_id" text NOT NULL,
	"origin" text NOT NULL,
	"local_id" text GENERATED ALWAYS AS (case when origin = 'library' then playlist_id end) STORED,
	"imported_id" text GENERATED ALWAYS AS (case when origin = 'imported' then playlist_id end) STORED,
	CONSTRAINT "playlist_folder_member_library_origin_playlist_id_pk" PRIMARY KEY("library","origin","playlist_id"),
	CONSTRAINT "playlist_folder_member_origin_check" CHECK ("playlist_folder_member"."origin" in ('library','imported'))
);
--> statement-breakpoint
CREATE TABLE "playlist_folder_undo" (
	"library" text PRIMARY KEY NOT NULL,
	"token" text NOT NULL,
	"previous" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "playlist_folder" ADD CONSTRAINT "playlist_folder_parent_id_playlist_folder_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."playlist_folder"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "playlist_folder_member" ADD CONSTRAINT "playlist_folder_member_folder_id_playlist_folder_id_fk" FOREIGN KEY ("folder_id") REFERENCES "public"."playlist_folder"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "playlist_folder_member" ADD CONSTRAINT "playlist_folder_member_local_id_library_playlist_id_fk" FOREIGN KEY ("local_id") REFERENCES "public"."library_playlist"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "playlist_folder_member" ADD CONSTRAINT "playlist_folder_member_imported_id_playlist_id_fk" FOREIGN KEY ("imported_id") REFERENCES "public"."playlist"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "playlist_folder_name_uidx" ON "playlist_folder" USING btree ("library",lower("name"));--> statement-breakpoint
CREATE INDEX "playlist_folder_parent_idx" ON "playlist_folder" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "playlist_folder_member_folder_idx" ON "playlist_folder_member" USING btree ("folder_id");--> statement-breakpoint
CREATE INDEX "playlist_folder_member_local_idx" ON "playlist_folder_member" USING btree ("local_id");--> statement-breakpoint
CREATE INDEX "playlist_folder_member_imported_idx" ON "playlist_folder_member" USING btree ("imported_id");