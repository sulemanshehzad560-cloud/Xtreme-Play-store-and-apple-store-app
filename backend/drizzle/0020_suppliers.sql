ALTER TYPE "public"."user_role" ADD VALUE 'supplier';--> statement-breakpoint
CREATE TABLE "suppliers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"contact_name" text,
	"contact_phone" text,
	"email" text,
	"notes" text,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "staff_profiles" ADD COLUMN "supplier_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "supplier_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "suppliers_name_unique" ON "suppliers" USING btree (lower("name"));--> statement-breakpoint
ALTER TABLE "staff_profiles" ADD CONSTRAINT "staff_profiles_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "staff_supplier_idx" ON "staff_profiles" USING btree ("supplier_id");--> statement-breakpoint
-- Existing supplier staff: one supplier per company name (case-insensitive), then link them.
INSERT INTO "suppliers" ("name")
SELECT DISTINCT ON (lower(btrim("supplier_company"))) btrim("supplier_company")
FROM "staff_profiles"
WHERE "is_supplier" AND coalesce(btrim("supplier_company"), '') <> ''
ORDER BY lower(btrim("supplier_company")), btrim("supplier_company")
ON CONFLICT DO NOTHING;--> statement-breakpoint
UPDATE "staff_profiles" AS sp SET "supplier_id" = s."id"
FROM "suppliers" AS s
WHERE sp."is_supplier" AND lower(btrim(sp."supplier_company")) = lower(s."name");
