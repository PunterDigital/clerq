CREATE TABLE "sign_in_limit" (
	"key" text PRIMARY KEY NOT NULL,
	"used_until" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "sign_in_limit_used_until_idx" ON "sign_in_limit" USING btree ("used_until");