ALTER TABLE "cal_events" DROP CONSTRAINT "cal_events_calendar_id_cal_calendars_id_fkey";--> statement-breakpoint
ALTER TABLE "cal_sync_state" DROP CONSTRAINT "cal_sync_state_calendar_id_cal_calendars_id_fkey";--> statement-breakpoint
ALTER TABLE "cal_calendars" ADD CONSTRAINT "cal_calendars_account_id_uq" UNIQUE("account_id","id");--> statement-breakpoint
CREATE INDEX "cal_sync_state_accountId_idx" ON "cal_sync_state" ("account_id");--> statement-breakpoint
ALTER TABLE "cal_events" ADD CONSTRAINT "cal_events_account_calendar_fkey" FOREIGN KEY ("account_id","calendar_id") REFERENCES "cal_calendars"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cal_sync_state" ADD CONSTRAINT "cal_sync_state_account_calendar_fkey" FOREIGN KEY ("account_id","calendar_id") REFERENCES "cal_calendars"("account_id","id") ON DELETE CASCADE;