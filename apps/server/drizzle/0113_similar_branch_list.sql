CREATE TABLE "similar_branch_list" (
	"provider" text NOT NULL,
	"branch_key" text NOT NULL,
	"items" jsonb NOT NULL,
	"known" boolean DEFAULT true NOT NULL,
	"scrape_job_id" text,
	"read_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "similar_branch_list_provider_branch_key_pk" PRIMARY KEY("provider","branch_key")
);
--> statement-breakpoint
ALTER TABLE "similar_branch_list" ADD CONSTRAINT "similar_branch_list_scrape_job_id_scrape_job_id_fk" FOREIGN KEY ("scrape_job_id") REFERENCES "public"."scrape_job"("id") ON DELETE set null ON UPDATE no action;