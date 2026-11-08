CREATE TABLE "final_pays" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"separation_date" date NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"earnings" jsonb NOT NULL,
	"deductions" jsonb NOT NULL,
	"clearance" jsonb NOT NULL,
	"basis" jsonb NOT NULL,
	"net_pay" numeric(12, 2) NOT NULL,
	"approved_by" text,
	"released_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "final_pays_employee_id_unique" UNIQUE("employee_id")
);
--> statement-breakpoint
ALTER TABLE "final_pays" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "pay_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"period_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"label" text NOT NULL,
	"amount" numeric(12, 2) DEFAULT '0' NOT NULL,
	"days" real,
	"created_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pay_entries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "separation_date" date;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "separation_reason" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "payroll_lines" ADD COLUMN "extra_earnings" numeric(12, 2) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "payroll_lines" ADD COLUMN "extra_items" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "final_pays" ADD CONSTRAINT "final_pays_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_entries" ADD CONSTRAINT "pay_entries_period_id_payroll_periods_id_fk" FOREIGN KEY ("period_id") REFERENCES "public"."payroll_periods"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_entries" ADD CONSTRAINT "pay_entries_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_entries" ADD CONSTRAINT "pay_entries_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pay_entries_period_idx" ON "pay_entries" USING btree ("period_id");--> statement-breakpoint
CREATE INDEX "pay_entries_employee_idx" ON "pay_entries" USING btree ("employee_id");