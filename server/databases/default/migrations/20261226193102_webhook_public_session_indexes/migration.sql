CREATE INDEX IF NOT EXISTS `webhook_deliveries_webhook_pending_idx` ON `webhook_deliveries` (`webhook_id`,`state`,`at`) WHERE "webhook_deliveries"."state" IN ('queued', 'claimed');--> statement-breakpoint
DROP INDEX IF EXISTS `webhook_deliveries_pending_idx`;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `webhook_deliveries_machine_idx` ON `webhook_deliveries` (`machine_id`) WHERE "webhook_deliveries"."machine_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `public_skills_discovery_idx` ON `public_skills` (`name`,`item_id`,`version`,`discovery`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `session_expires_at_idx` ON `session` (`expires_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `pairings_expires_at_idx` ON `pairings` (`expires_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `pairings_used_at_idx` ON `pairings` (`used_at`) WHERE "pairings"."used_at" IS NOT NULL;
