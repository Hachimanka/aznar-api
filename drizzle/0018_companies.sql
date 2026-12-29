ALTER TABLE "payroll_periods" DROP CONSTRAINT "payroll_periods_end_date_unique";--> statement-breakpoint
ALTER TABLE "announcements" ADD COLUMN "company" text;--> statement-breakpoint
ALTER TABLE "applicants" ADD COLUMN "company" text DEFAULT 'ASC' NOT NULL;--> statement-breakpoint
ALTER TABLE "audit_log" ADD COLUMN "company" text;--> statement-breakpoint
ALTER TABLE "cadets" ADD COLUMN "company" text DEFAULT 'ASC' NOT NULL;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "company" text DEFAULT 'ASC' NOT NULL;--> statement-breakpoint
ALTER TABLE "payroll_periods" ADD COLUMN "company" text DEFAULT 'ASC' NOT NULL;--> statement-breakpoint
ALTER TABLE "trainees" ADD COLUMN "company" text DEFAULT 'ASC' NOT NULL;--> statement-breakpoint
ALTER TABLE "vessels" ADD COLUMN "company" text DEFAULT 'ASC' NOT NULL;--> statement-breakpoint
CREATE INDEX "employees_company_idx" ON "employees" USING btree ("company");--> statement-breakpoint
CREATE UNIQUE INDEX "payroll_periods_company_end_uq" ON "payroll_periods" USING btree ("company","end_date");--> statement-breakpoint
-- Vessels take their registered owner from FleetWatch (src/data/vesselOwners.ts); everything else stays ASC
UPDATE "vessels" SET "company" = 'EBASCO' WHERE regexp_replace(regexp_replace(upper(trim("name")), '\s+', ' ', 'g'), '^M\s*[./]?\s*V\.?\s+', '') IN ('MELRIVIC 1', 'MELRIVIC 2', 'MELRIVIC 7', 'WATER TAXI');--> statement-breakpoint
UPDATE "vessels" SET "company" = 'TSTI' WHERE regexp_replace(regexp_replace(upper(trim("name")), '\s+', ' ', 'g'), '^M\s*[./]?\s*V\.?\s+', '') IN ('MANOLING 2 (LCT)', 'MANOLING 2');
--> statement-breakpoint
-- Everything logged before companies existed happened in ASC
UPDATE "audit_log" SET "company" = 'ASC' WHERE "company" IS NULL;
