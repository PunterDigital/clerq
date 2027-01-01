CREATE TABLE "telemetry_install" (
	"install_id" uuid PRIMARY KEY NOT NULL,
	"version" text NOT NULL,
	"os" text,
	"architecture" text,
	"server_type" text,
	"database_version" text,
	"users" text,
	"first_seen_on" date DEFAULT current_date NOT NULL,
	"last_seen_on" date DEFAULT current_date NOT NULL
);
--> statement-breakpoint
ALTER TABLE "instance_settings" ADD COLUMN "telemetry_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "instance_settings" ADD COLUMN "telemetry_details" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "instance_settings" ADD COLUMN "install_id" uuid;--> statement-breakpoint
ALTER TABLE "instance_settings" ADD COLUMN "telemetry_next_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "telemetry_install_last_seen_on_idx" ON "telemetry_install" USING btree ("last_seen_on");--> statement-breakpoint
CREATE INDEX "telemetry_install_first_seen_on_idx" ON "telemetry_install" USING btree ("first_seen_on");