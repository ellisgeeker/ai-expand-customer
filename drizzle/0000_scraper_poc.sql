CREATE TABLE "scraper_accounts" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "scraper_accounts_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"handle" text NOT NULL,
	"status" text DEFAULT 'registered' NOT NULL,
	"health_score" numeric(5, 2) DEFAULT '100' NOT NULL,
	"egress_ip" text,
	"region" text,
	"profile_dir" text,
	"credentials_encrypted" "bytea",
	"daily_quota_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"cooling_until" timestamp with time zone,
	"last_risk_signal" text,
	"last_risk_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scraper_accounts_handle_unique" UNIQUE("handle")
);
--> statement-breakpoint
CREATE TABLE "scraper_requests" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "scraper_requests_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"channel" text NOT NULL,
	"account_id" bigint,
	"operation" text NOT NULL,
	"items_returned" integer DEFAULT 0 NOT NULL,
	"items_new" integer DEFAULT 0 NOT NULL,
	"items_invalid" integer DEFAULT 0 NOT NULL,
	"latency_ms" integer,
	"status" text NOT NULL,
	"risk_signal" text,
	"raw_object_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "x_posts" (
	"id" text PRIMARY KEY NOT NULL,
	"author_id" text NOT NULL,
	"conversation_id" text,
	"text" text NOT NULL,
	"lang" text,
	"public_metrics" jsonb NOT NULL,
	"posted_at" timestamp with time zone NOT NULL,
	"source" text NOT NULL,
	"query" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "x_users" (
	"id" text PRIMARY KEY NOT NULL,
	"username" text NOT NULL,
	"name" text,
	"description" text,
	"location" text,
	"protected" text DEFAULT 'no' NOT NULL,
	"public_metrics" jsonb NOT NULL,
	"registered_at" timestamp with time zone,
	"timeline_fetched_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "scraper_requests" ADD CONSTRAINT "scraper_requests_account_id_scraper_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."scraper_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "scraper_accounts_status_idx" ON "scraper_accounts" USING btree ("status");--> statement-breakpoint
CREATE INDEX "scraper_accounts_status_health_idx" ON "scraper_accounts" USING btree ("status","health_score" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "scraper_requests_created_idx" ON "scraper_requests" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "scraper_requests_account_idx" ON "scraper_requests" USING btree ("account_id","created_at");--> statement-breakpoint
CREATE INDEX "scraper_requests_op_idx" ON "scraper_requests" USING btree ("operation","status","created_at");--> statement-breakpoint
CREATE INDEX "x_posts_query_idx" ON "x_posts" USING btree ("query");--> statement-breakpoint
CREATE INDEX "x_posts_created_idx" ON "x_posts" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "x_users_username_idx" ON "x_users" USING btree ("username");