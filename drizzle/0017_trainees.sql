CREATE TABLE "trainee_attendance" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trainee_id" uuid NOT NULL,
	"date" date NOT NULL,
	"status" text DEFAULT 'present' NOT NULL,
	"time_in" text,
	"break_out" text,
	"break_in" text,
	"time_out" text,
	"minutes" integer DEFAULT 0 NOT NULL,
	"remarks" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "trainee_attendance" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "trainees" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"first_name" text NOT NULL,
	"middle_name" text DEFAULT '' NOT NULL,
	"last_name" text NOT NULL,
	"email" text DEFAULT '' NOT NULL,
	"phone" text DEFAULT '' NOT NULL,
	"department" text DEFAULT '' NOT NULL,
	"supervisor" text DEFAULT '' NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date,
	"status" text DEFAULT 'ongoing' NOT NULL,
	"trade" text DEFAULT '' NOT NULL,
	"agreement_no" text DEFAULT '' NOT NULL,
	"school" text DEFAULT '' NOT NULL,
	"course" text DEFAULT '' NOT NULL,
	"coordinator" text DEFAULT '' NOT NULL,
	"coordinator_contact" text DEFAULT '' NOT NULL,
	"required_hours" integer,
	"remarks" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "trainees" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "trainee_attendance" ADD CONSTRAINT "trainee_attendance_trainee_id_trainees_id_fk" FOREIGN KEY ("trainee_id") REFERENCES "public"."trainees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "trainee_attendance_day_idx" ON "trainee_attendance" USING btree ("trainee_id","date");--> statement-breakpoint
CREATE INDEX "trainees_kind_idx" ON "trainees" USING btree ("kind","status");