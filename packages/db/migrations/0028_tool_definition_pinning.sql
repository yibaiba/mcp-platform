ALTER TABLE "tools" ADD COLUMN "definition_hash" text;--> statement-breakpoint
ALTER TABLE "tools" ADD COLUMN "approved_definition_hash" text;--> statement-breakpoint
ALTER TABLE "tools" ADD COLUMN "previous_definition" jsonb;--> statement-breakpoint
ALTER TABLE "tools" ADD COLUMN "definition_changed_at" timestamp with time zone;