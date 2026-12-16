CREATE TABLE `webhook_deliveries` (
	`id` text PRIMARY KEY,
	`webhook_id` text NOT NULL,
	`at` integer NOT NULL,
	`outcome` text NOT NULL,
	`replay_key` text,
	`payload` text,
	`state` text,
	`machine_id` text,
	`claimed_at` integer,
	`finished_at` integer,
	`runner` text,
	`session_id` text,
	`detail` text,
	CONSTRAINT `fk_webhook_deliveries_webhook_id_webhooks_id_fk` FOREIGN KEY (`webhook_id`) REFERENCES `webhooks`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_webhook_deliveries_machine_id_loadout_machines_id_fk` FOREIGN KEY (`machine_id`) REFERENCES `loadout_machines`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE TABLE `webhooks` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`name` text NOT NULL,
	`token_hash` text NOT NULL UNIQUE,
	`enabled` integer DEFAULT true NOT NULL,
	`signature` text,
	`prompt` text NOT NULL,
	`fields` text,
	`provider` text NOT NULL,
	`model` text NOT NULL,
	`options` text NOT NULL,
	`project` text NOT NULL,
	`worktree_base` text,
	`machine_id` text,
	`any_computer` integer DEFAULT false NOT NULL,
	`filters` text NOT NULL,
	`replay_key` text,
	`max_per_hour` integer NOT NULL,
	`max_age_seconds` integer NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_webhooks_workspace_id_loadout_workspaces_id_fk` FOREIGN KEY (`workspace_id`) REFERENCES `loadout_workspaces`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_webhooks_machine_id_loadout_machines_id_fk` FOREIGN KEY (`machine_id`) REFERENCES `loadout_machines`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE INDEX `webhook_deliveries_webhook_at_idx` ON `webhook_deliveries` (`webhook_id`,`at`);--> statement-breakpoint
CREATE UNIQUE INDEX `webhook_deliveries_replay_idx` ON `webhook_deliveries` (`webhook_id`,`replay_key`) WHERE "webhook_deliveries"."outcome" = 'accepted' AND "webhook_deliveries"."replay_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `webhook_deliveries_pending_idx` ON `webhook_deliveries` (`state`,`at`) WHERE "webhook_deliveries"."state" IN ('queued', 'claimed');--> statement-breakpoint
CREATE INDEX `webhooks_workspace_idx` ON `webhooks` (`workspace_id`);--> statement-breakpoint
CREATE INDEX `webhooks_machine_idx` ON `webhooks` (`machine_id`);