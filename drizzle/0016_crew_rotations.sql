CREATE TABLE "crew_rotations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"vessel_id" uuid NOT NULL,
	"rank" text NOT NULL,
	"planned_date" date NOT NULL,
	"port" text DEFAULT '' NOT NULL,
	"joining_employee_id" uuid,
	"relieves_id" uuid,
	"status" text DEFAULT 'planned' NOT NULL,
	"stint_id" uuid,
	"remarks" text DEFAULT '' NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "crew_rotations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "crew_rotations" ADD CONSTRAINT "crew_rotations_vessel_id_vessels_id_fk" FOREIGN KEY ("vessel_id") REFERENCES "public"."vessels"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crew_rotations" ADD CONSTRAINT "crew_rotations_joining_employee_id_employees_id_fk" FOREIGN KEY ("joining_employee_id") REFERENCES "public"."employees"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crew_rotations" ADD CONSTRAINT "crew_rotations_relieves_id_crew_assignments_id_fk" FOREIGN KEY ("relieves_id") REFERENCES "public"."crew_assignments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crew_rotations" ADD CONSTRAINT "crew_rotations_stint_id_crew_assignments_id_fk" FOREIGN KEY ("stint_id") REFERENCES "public"."crew_assignments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crew_rotations" ADD CONSTRAINT "crew_rotations_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "crew_rotations_vessel_idx" ON "crew_rotations" USING btree ("vessel_id","planned_date");--> statement-breakpoint
CREATE INDEX "crew_rotations_status_idx" ON "crew_rotations" USING btree ("status","planned_date");