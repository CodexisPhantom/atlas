CREATE TABLE "cal_accounts" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"provider" text NOT NULL,
	"email" text NOT NULL,
	"username" text NOT NULL,
	"password_encrypted" text NOT NULL,
	"server_url" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"last_error" text,
	"failure_count" integer DEFAULT 0 NOT NULL,
	"next_retry_at" timestamp,
	"last_success_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cal_calendars" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"href" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"color" text,
	"supported_components" text[] NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "cal_calendars_account_href_uq" UNIQUE("account_id","href")
);
--> statement-breakpoint
CREATE TABLE "cal_event_attendees" (
	"id" text PRIMARY KEY,
	"event_id" text NOT NULL,
	"email" text,
	"name" text,
	"role" text,
	"status" text
);
--> statement-breakpoint
CREATE TABLE "cal_events" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"calendar_id" text NOT NULL,
	"external_id" text NOT NULL,
	"uid" text NOT NULL,
	"recurrence_id" text,
	"resource_href" text NOT NULL,
	"summary" text,
	"description" text,
	"location" text,
	"status" text,
	"start" timestamp NOT NULL,
	"end" timestamp NOT NULL,
	"all_day" boolean DEFAULT false NOT NULL,
	"recurring" boolean DEFAULT false NOT NULL,
	"organizer" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "cal_events_calendar_external_uq" UNIQUE("calendar_id","external_id")
);
--> statement-breakpoint
CREATE TABLE "cal_sync_state" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"calendar_id" text NOT NULL CONSTRAINT "cal_sync_state_calendar_uq" UNIQUE,
	"last_run_at" timestamp NOT NULL,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "cal_accounts_userId_idx" ON "cal_accounts" ("user_id");--> statement-breakpoint
CREATE INDEX "cal_calendars_accountId_idx" ON "cal_calendars" ("account_id");--> statement-breakpoint
CREATE INDEX "cal_event_attendees_eventId_idx" ON "cal_event_attendees" ("event_id");--> statement-breakpoint
CREATE INDEX "cal_events_account_start_idx" ON "cal_events" ("account_id","start");--> statement-breakpoint
CREATE INDEX "cal_events_calendar_start_idx" ON "cal_events" ("calendar_id","start");--> statement-breakpoint
ALTER TABLE "cal_accounts" ADD CONSTRAINT "cal_accounts_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cal_calendars" ADD CONSTRAINT "cal_calendars_account_id_cal_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "cal_accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cal_event_attendees" ADD CONSTRAINT "cal_event_attendees_event_id_cal_events_id_fkey" FOREIGN KEY ("event_id") REFERENCES "cal_events"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cal_events" ADD CONSTRAINT "cal_events_account_id_cal_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "cal_accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cal_events" ADD CONSTRAINT "cal_events_calendar_id_cal_calendars_id_fkey" FOREIGN KEY ("calendar_id") REFERENCES "cal_calendars"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cal_sync_state" ADD CONSTRAINT "cal_sync_state_account_id_cal_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "cal_accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cal_sync_state" ADD CONSTRAINT "cal_sync_state_calendar_id_cal_calendars_id_fkey" FOREIGN KEY ("calendar_id") REFERENCES "cal_calendars"("id") ON DELETE CASCADE;