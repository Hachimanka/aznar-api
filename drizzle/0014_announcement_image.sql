ALTER TABLE "announcements" ADD COLUMN "image_url" text;--> statement-breakpoint
ALTER TABLE "announcements" ADD COLUMN "image_mode" text DEFAULT 'background' NOT NULL;