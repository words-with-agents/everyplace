ALTER TABLE `webhooks` ADD `schedule` text;--> statement-breakpoint
ALTER TABLE `webhooks` ADD `next_run_at` integer;--> statement-breakpoint
CREATE INDEX `webhooks_next_run_idx` ON `webhooks` (`next_run_at`) WHERE "webhooks"."next_run_at" IS NOT NULL;