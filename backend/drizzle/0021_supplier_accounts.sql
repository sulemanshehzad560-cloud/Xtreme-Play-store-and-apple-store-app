CREATE TYPE "public"."supplier_entry_kind" AS ENUM('payment', 'adjustment');--> statement-breakpoint
CREATE TABLE "supplier_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"supplier_id" uuid NOT NULL,
	"kind" "supplier_entry_kind" NOT NULL,
	"amount_minor" integer NOT NULL,
	"entry_date" date NOT NULL,
	"reference" text,
	"note" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "supplier_entries_amount" CHECK (("supplier_entries"."kind" = 'payment' and "supplier_entries"."amount_minor" > 0) or ("supplier_entries"."kind" = 'adjustment' and "supplier_entries"."amount_minor" <> 0))
);
--> statement-breakpoint
CREATE TABLE "supplier_rates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"supplier_id" uuid NOT NULL,
	"hourly_rate_minor" integer NOT NULL,
	"effective_from" date NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "supplier_rates_rate_nonneg" CHECK ("supplier_rates"."hourly_rate_minor" >= 0)
);
--> statement-breakpoint
ALTER TABLE "supplier_entries" ADD CONSTRAINT "supplier_entries_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_entries" ADD CONSTRAINT "supplier_entries_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_rates" ADD CONSTRAINT "supplier_rates_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_rates" ADD CONSTRAINT "supplier_rates_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "supplier_entries_supplier_date_idx" ON "supplier_entries" USING btree ("supplier_id","entry_date");--> statement-breakpoint
CREATE UNIQUE INDEX "supplier_rates_supplier_date_unique" ON "supplier_rates" USING btree ("supplier_id","effective_from");