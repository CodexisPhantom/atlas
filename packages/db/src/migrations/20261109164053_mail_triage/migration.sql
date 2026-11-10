ALTER TABLE "mail_messages" ADD COLUMN "body_text" text;--> statement-breakpoint
ALTER TABLE "mail_messages" ADD COLUMN "snippet" text;--> statement-breakpoint
ALTER TABLE "mail_threads" ADD COLUMN "triage_category" text;--> statement-breakpoint
ALTER TABLE "mail_threads" ADD COLUMN "triage_score" integer;--> statement-breakpoint
ALTER TABLE "mail_threads" ADD COLUMN "summary" text;--> statement-breakpoint
ALTER TABLE "mail_threads" ADD COLUMN "triaged_at" timestamp;