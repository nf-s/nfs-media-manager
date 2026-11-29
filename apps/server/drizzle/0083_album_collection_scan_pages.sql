CREATE TABLE "album_collection_scan_page" (
	"scan_id" text NOT NULL,
	"page" integer NOT NULL,
	"response_id" text NOT NULL,
	"payload" jsonb NOT NULL,
	CONSTRAINT "album_collection_scan_page_scan_id_page_pk" PRIMARY KEY("scan_id","page")
);
--> statement-breakpoint
ALTER TABLE "album_collection_scan_page" ADD CONSTRAINT "album_collection_scan_page_scan_id_scrape_job_id_fk" FOREIGN KEY ("scan_id") REFERENCES "public"."scrape_job"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "album_collection_scan_page" ADD CONSTRAINT "album_collection_scan_page_response_id_provider_response_id_fk" FOREIGN KEY ("response_id") REFERENCES "public"."provider_response"("id") ON DELETE cascade ON UPDATE no action;