CREATE OR REPLACE FUNCTION atlas_normalize_email(value text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT nullif(
    lower(btrim(regexp_replace(btrim(coalesce(value, '')), '^mailto:\s*', '', 'i'))),
    ''
  )
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION atlas_mail_participants(parties jsonb)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT coalesce(
    (
      SELECT array_agg(email ORDER BY email)
      FROM (
        SELECT DISTINCT atlas_normalize_email(party ->> 'address') AS email
        FROM jsonb_array_elements(coalesce(parties, '[]'::jsonb)) AS party
      ) AS addresses
      WHERE email IS NOT NULL
    ),
    ARRAY[]::text[]
  )
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION atlas_mail_participant_names(parties jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT coalesce(
    jsonb_object_agg(email, coalesce(name, '')),
    '{}'::jsonb
  )
  FROM (
    SELECT DISTINCT ON (atlas_normalize_email(party ->> 'address'))
      atlas_normalize_email(party ->> 'address') AS email,
      nullif(btrim(party ->> 'name'), '') AS name
    FROM jsonb_array_elements(coalesce(parties, '[]'::jsonb)) AS party
    WHERE atlas_normalize_email(party ->> 'address') IS NOT NULL
    ORDER BY atlas_normalize_email(party ->> 'address'),
      nullif(btrim(party ->> 'name'), '') DESC NULLS LAST
  ) AS entries
$$;--> statement-breakpoint
ALTER TABLE "mail_messages" ADD COLUMN "participants" text[] GENERATED ALWAYS AS (atlas_mail_participants(coalesce("from", '[]'::jsonb) || coalesce("to", '[]'::jsonb) || coalesce("cc", '[]'::jsonb))) STORED;--> statement-breakpoint
ALTER TABLE "mail_messages" ADD COLUMN "participant_names" jsonb GENERATED ALWAYS AS (atlas_mail_participant_names(coalesce("from", '[]'::jsonb) || coalesce("to", '[]'::jsonb) || coalesce("cc", '[]'::jsonb))) STORED;--> statement-breakpoint
CREATE INDEX "cal_event_attendees_email_idx" ON "cal_event_attendees" (atlas_normalize_email(email));--> statement-breakpoint
CREATE INDEX "cal_events_organizer_email_idx" ON "cal_events" (atlas_normalize_email(organizer ->> 'email'));--> statement-breakpoint
CREATE INDEX "mail_messages_participants_idx" ON "mail_messages" USING gin ("participants");--> statement-breakpoint
CREATE INDEX "mail_threads_account_lastMessageAt_idx" ON "mail_threads" ("account_id","last_message_at");
