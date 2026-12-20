-- Drain old workers before applying this migration and resume traffic only on key-aware workers.
-- Old workers return 401 for migrated computers. Roll back only to a build that supports key IDs.
CREATE TABLE `apikey` (
	`id` text PRIMARY KEY,
	`config_id` text DEFAULT 'default' NOT NULL,
	`name` text,
	`start` text,
	`reference_id` text NOT NULL,
	`prefix` text,
	`key` text NOT NULL,
	`refill_interval` integer,
	`refill_amount` integer,
	`last_refill_at` integer,
	`enabled` integer DEFAULT true,
	`rate_limit_enabled` integer DEFAULT true,
	`rate_limit_time_window` integer DEFAULT 86400000,
	`rate_limit_max` integer DEFAULT 10,
	`request_count` integer DEFAULT 0,
	`remaining` integer,
	`last_request` integer,
	`expires_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`permissions` text,
	`metadata` text
);
--> statement-breakpoint
CREATE INDEX `apikey_configId_idx` ON `apikey` (`config_id`);--> statement-breakpoint
CREATE INDEX `apikey_referenceId_idx` ON `apikey` (`reference_id`);--> statement-breakpoint
CREATE INDEX `apikey_key_idx` ON `apikey` (`key`);--> statement-breakpoint
-- Move each computer token into the api-key plugin. Both store SHA-256 of the token: ours as hex, the plugin's as
-- unpadded base64url, so the hex is re-encoded 3 digits (12 bits, 2 characters) at a time. The key takes the computer's
-- id, and `token_hash` then holds that id, so the old hex lookup no longer matches a migrated computer.
WITH RECURSIVE hex(id, rest, out) AS (
	SELECT `id`, `token_hash` || '00', '' FROM `everyplace_machines`
	WHERE length(`token_hash`) = 64 AND `token_hash` NOT GLOB '*[^0-9a-f]*'
	UNION ALL
	SELECT id, substr(rest, 4), out
		|| substr('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_',
			(instr('0123456789abcdef', substr(rest, 1, 1)) - 1) * 4 + (instr('0123456789abcdef', substr(rest, 2, 1)) - 1) / 4 + 1, 1)
		|| substr('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_',
			((instr('0123456789abcdef', substr(rest, 2, 1)) - 1) % 4) * 16 + instr('0123456789abcdef', substr(rest, 3, 1)), 1)
	FROM hex WHERE rest != ''
)
INSERT INTO `apikey` (`id`, `config_id`, `reference_id`, `prefix`, `key`, `enabled`, `rate_limit_enabled`, `request_count`, `created_at`, `updated_at`, `metadata`)
SELECT m.`id`, 'default', w.`user_id`, 'lo_', substr(hex.out, 1, 43), 1, 0, 0, m.`created_at`, m.`created_at`,
	json_object('machineId', m.`id`, 'workspaceId', m.`workspace_id`)
FROM hex
JOIN `everyplace_machines` m ON m.`id` = hex.id
JOIN `everyplace_workspaces` w ON w.`id` = m.`workspace_id`
WHERE hex.rest = '';
--> statement-breakpoint
UPDATE `everyplace_machines` SET `token_hash` = `id` WHERE `id` IN (SELECT `id` FROM `apikey`);
