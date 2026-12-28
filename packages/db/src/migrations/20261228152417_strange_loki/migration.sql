CREATE TABLE "notes" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"content" text NOT NULL,
	"message_id" text,
	"event_id" text,
	"contact_id" text,
	"search" tsvector GENERATED ALWAYS AS (to_tsvector('simple', coalesce(content, ''))) STORED,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tasks" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"title" text NOT NULL,
	"priority" text DEFAULT 'medium' NOT NULL,
	"due_date" date,
	"status" text DEFAULT 'open' NOT NULL,
	"source" text DEFAULT 'manual' NOT NULL,
	"completed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD COLUMN "vault" text;--> statement-breakpoint
CREATE INDEX "notes_userId_idx" ON "notes" ("user_id");--> statement-breakpoint
CREATE INDEX "notes_messageId_idx" ON "notes" ("message_id");--> statement-breakpoint
CREATE INDEX "notes_eventId_idx" ON "notes" ("event_id");--> statement-breakpoint
CREATE INDEX "notes_contactId_idx" ON "notes" ("contact_id");--> statement-breakpoint
CREATE INDEX "notes_search_idx" ON "notes" USING gin ("search");--> statement-breakpoint
CREATE INDEX "tasks_userId_status_idx" ON "tasks" ("user_id","status");--> statement-breakpoint
CREATE INDEX "tasks_userId_dueDate_idx" ON "tasks" ("user_id","due_date");--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_message_id_mail_messages_id_fkey" FOREIGN KEY ("message_id") REFERENCES "mail_messages"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_event_id_cal_events_id_fkey" FOREIGN KEY ("event_id") REFERENCES "cal_events"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_contact_id_contacts_id_fkey" FOREIGN KEY ("contact_id") REFERENCES "contacts"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;