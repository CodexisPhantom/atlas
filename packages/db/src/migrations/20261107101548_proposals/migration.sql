CREATE TABLE "proposals" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"idempotency_key" text NOT NULL UNIQUE,
	"action_type" text NOT NULL,
	"summary" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"actor" text NOT NULL,
	"execution_started_at" timestamp,
	"result" jsonb,
	"error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "proposals_userId_status_idx" ON "proposals" ("user_id","status");--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;