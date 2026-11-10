ALTER TABLE "mail_messages" ADD COLUMN "search" tsvector GENERATED ALWAYS AS (setweight(to_tsvector('simple', coalesce(subject, '')), 'A') || setweight(to_tsvector('simple', coalesce(body_text, '')), 'B')) STORED;--> statement-breakpoint
ALTER TABLE "mail_messages" ADD COLUMN "embedding" vector;--> statement-breakpoint
ALTER TABLE "mail_messages" ADD COLUMN "embedding_model" text;--> statement-breakpoint
CREATE INDEX "mail_messages_search_idx" ON "mail_messages" USING gin ("search");