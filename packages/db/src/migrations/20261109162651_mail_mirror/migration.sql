CREATE TABLE "mail_messages" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"thread_id" text NOT NULL,
	"external_id" text NOT NULL,
	"folder" text NOT NULL,
	"uid" integer NOT NULL,
	"uid_validity" text NOT NULL,
	"message_id" text,
	"in_reply_to" text,
	"subject" text,
	"from" jsonb NOT NULL,
	"to" jsonb NOT NULL,
	"cc" jsonb NOT NULL,
	"date" timestamp,
	"flags" text[] NOT NULL,
	"labels" text[] NOT NULL,
	"size" integer,
	"attachments" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "mail_messages_account_external_uq" UNIQUE("account_id","external_id")
);
--> statement-breakpoint
CREATE TABLE "mail_threads" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"external_id" text NOT NULL,
	"subject" text,
	"last_message_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "mail_threads_account_external_uq" UNIQUE("account_id","external_id")
);
--> statement-breakpoint
CREATE TABLE "sync_state" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"folder" text NOT NULL,
	"uid_validity" text NOT NULL,
	"last_uid" integer NOT NULL,
	"highest_modseq" text,
	"last_run_at" timestamp NOT NULL,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "sync_state_account_folder_uq" UNIQUE("account_id","folder")
);
--> statement-breakpoint
CREATE INDEX "mail_messages_threadId_idx" ON "mail_messages" ("thread_id");--> statement-breakpoint
CREATE INDEX "mail_messages_account_folder_idx" ON "mail_messages" ("account_id","folder");--> statement-breakpoint
ALTER TABLE "mail_messages" ADD CONSTRAINT "mail_messages_account_id_mail_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "mail_accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mail_messages" ADD CONSTRAINT "mail_messages_thread_id_mail_threads_id_fkey" FOREIGN KEY ("thread_id") REFERENCES "mail_threads"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mail_threads" ADD CONSTRAINT "mail_threads_account_id_mail_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "mail_accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sync_state" ADD CONSTRAINT "sync_state_account_id_mail_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "mail_accounts"("id") ON DELETE CASCADE;