CREATE TABLE "payslip_emails" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"period_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"email" text NOT NULL,
	"status" text NOT NULL,
	"error" text,
	"sent_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "payslip_emails" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "adjustments" ADD COLUMN "loan_type" text;--> statement-breakpoint
ALTER TABLE "adjustments" ADD COLUMN "principal" numeric(12, 2);--> statement-breakpoint
ALTER TABLE "adjustments" ADD COLUMN "start_date" date;--> statement-breakpoint
ALTER TABLE "employee_requests" ADD COLUMN "data" jsonb;--> statement-breakpoint
ALTER TABLE "employee_requests" ADD COLUMN "start_date" date;--> statement-breakpoint
ALTER TABLE "employee_requests" ADD COLUMN "end_date" date;--> statement-breakpoint
ALTER TABLE "employee_requests" ADD COLUMN "filed_by_id" uuid;--> statement-breakpoint
ALTER TABLE "payslip_emails" ADD CONSTRAINT "payslip_emails_period_id_payroll_periods_id_fk" FOREIGN KEY ("period_id") REFERENCES "public"."payroll_periods"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payslip_emails" ADD CONSTRAINT "payslip_emails_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payslip_emails" ADD CONSTRAINT "payslip_emails_sent_by_id_users_id_fk" FOREIGN KEY ("sent_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "payslip_emails_period_idx" ON "payslip_emails" USING btree ("period_id","created_at");--> statement-breakpoint
ALTER TABLE "employee_requests" ADD CONSTRAINT "employee_requests_filed_by_id_users_id_fk" FOREIGN KEY ("filed_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "requests_kind_dates_idx" ON "employee_requests" USING btree ("kind","status","start_date","end_date");--> statement-breakpoint
-- Existing loans: guess the type from the name (HR can correct it); principal and start date stay unknown
UPDATE "adjustments" SET "loan_type" = CASE
  WHEN "name" ILIKE '%sss%' THEN 'sss'
  WHEN "name" ILIKE '%pag-ibig%' OR "name" ILIKE '%pagibig%' OR "name" ILIKE '%hdmf%' THEN 'pagibig'
  WHEN "name" ILIKE '%cash advance%' OR "name" ILIKE '%vale%' THEN 'cash_advance'
  ELSE 'company' END
WHERE "category" = 'loan' AND "loan_type" IS NULL;
