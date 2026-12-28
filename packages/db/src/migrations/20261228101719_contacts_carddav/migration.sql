CREATE TABLE "card_accounts" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"provider" text NOT NULL,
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
CREATE TABLE "card_address_books" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"href" text NOT NULL,
	"name" text NOT NULL,
	"sync_token" text,
	"ctag" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "card_address_books_account_href_uq" UNIQUE("account_id","href")
);
--> statement-breakpoint
CREATE TABLE "contacts" (
	"id" text PRIMARY KEY,
	"provider" text NOT NULL,
	"account_id" text NOT NULL,
	"address_book" text NOT NULL,
	"external_id" text NOT NULL,
	"etag" text,
	"uid" text,
	"display_name" text,
	"first_name" text,
	"last_name" text,
	"organization" text,
	"emails" jsonb NOT NULL,
	"phones" jsonb NOT NULL,
	"notes" text,
	"vcard" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "contacts_provider_account_external_uq" UNIQUE("provider","account_id","external_id")
);
--> statement-breakpoint
CREATE INDEX "card_accounts_userId_idx" ON "card_accounts" ("user_id");--> statement-breakpoint
CREATE INDEX "contacts_account_addressBook_idx" ON "contacts" ("account_id","address_book");--> statement-breakpoint
ALTER TABLE "card_accounts" ADD CONSTRAINT "card_accounts_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "card_address_books" ADD CONSTRAINT "card_address_books_account_id_card_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "card_accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_account_id_card_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "card_accounts"("id") ON DELETE CASCADE;