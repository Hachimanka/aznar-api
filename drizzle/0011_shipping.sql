CREATE TABLE "cadets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"first_name" text NOT NULL,
	"middle_name" text DEFAULT '' NOT NULL,
	"last_name" text NOT NULL,
	"email" text DEFAULT '' NOT NULL,
	"phone" text DEFAULT '' NOT NULL,
	"birthday" date,
	"school" text DEFAULT '' NOT NULL,
	"course" text DEFAULT 'bsmt' NOT NULL,
	"batch" text DEFAULT '' NOT NULL,
	"stage" text DEFAULT 'applicant' NOT NULL,
	"stage_history" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"vessel_id" uuid,
	"embark_date" date,
	"disembark_date" date,
	"required_sea_days" integer DEFAULT 365 NOT NULL,
	"evaluation" text DEFAULT '' NOT NULL,
	"employee_id" uuid,
	"remarks" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cadets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "crew_assignments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"vessel_id" uuid NOT NULL,
	"rank" text NOT NULL,
	"embark_date" date NOT NULL,
	"embark_port" text DEFAULT '' NOT NULL,
	"disembark_date" date,
	"disembark_port" text DEFAULT '' NOT NULL,
	"disembark_reason" text,
	"remarks" text DEFAULT '' NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "crew_assignments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "license_alerts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"record_id" uuid NOT NULL,
	"expiry_date" date NOT NULL,
	"threshold" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "license_alerts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "vessels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"imo_no" text DEFAULT '' NOT NULL,
	"type" text DEFAULT 'other' NOT NULL,
	"flag" text DEFAULT 'Philippines' NOT NULL,
	"gross_tonnage" real,
	"home_port" text DEFAULT '' NOT NULL,
	"complement" integer,
	"status" text DEFAULT 'active' NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vessels_name_unique" UNIQUE("name")
);
--> statement-breakpoint
ALTER TABLE "vessels" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "cadets" ADD CONSTRAINT "cadets_vessel_id_vessels_id_fk" FOREIGN KEY ("vessel_id") REFERENCES "public"."vessels"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cadets" ADD CONSTRAINT "cadets_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crew_assignments" ADD CONSTRAINT "crew_assignments_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crew_assignments" ADD CONSTRAINT "crew_assignments_vessel_id_vessels_id_fk" FOREIGN KEY ("vessel_id") REFERENCES "public"."vessels"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crew_assignments" ADD CONSTRAINT "crew_assignments_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "license_alerts" ADD CONSTRAINT "license_alerts_record_id_employee_records_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."employee_records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "crew_assignments_employee_idx" ON "crew_assignments" USING btree ("employee_id","embark_date");--> statement-breakpoint
CREATE INDEX "crew_assignments_vessel_idx" ON "crew_assignments" USING btree ("vessel_id","embark_date");--> statement-breakpoint
CREATE UNIQUE INDEX "license_alerts_uq" ON "license_alerts" USING btree ("record_id","expiry_date","threshold");