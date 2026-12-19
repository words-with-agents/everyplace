-- The release before this one still read tokens from `organization_tokens`, `skill_tokens` and the hex hash in
-- `loadout_machines.token_hash`. Move the ones minted since 20261219125422 and 20261219140000 ran into the api-key
-- plugin the same way (hex SHA-256 re-encoded as unpadded base64url, 3 digits at a time), skipping keys that exist, then
-- drop both tables and rename `token_hash`, which now holds an api key id, to `key_id`. A row left in either table whose
-- owner is gone could not be used, and leaves with the table.
INSERT INTO `apikey` (`id`, `config_id`, `name`, `reference_id`, `prefix`, `key`, `enabled`, `rate_limit_enabled`, `request_count`, `created_at`, `updated_at`, `metadata`)
WITH RECURSIVE hex(id, rest, out) AS (
	SELECT `id`, `token_hash` || '00', '' FROM (
		SELECT `id`, `token_hash` FROM `organization_tokens` UNION ALL SELECT `id`, `token_hash` FROM `skill_tokens`
		UNION ALL SELECT `id`, `token_hash` FROM `loadout_machines`
	)
	WHERE `id` NOT IN (SELECT `id` FROM `apikey`) AND length(`token_hash`) = 64 AND `token_hash` NOT GLOB '*[^0-9a-f]*'
	UNION ALL
	SELECT id, substr(rest, 4), out
		|| substr('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_',
			(instr('0123456789abcdef', substr(rest, 1, 1)) - 1) * 4 + (instr('0123456789abcdef', substr(rest, 2, 1)) - 1) / 4 + 1, 1)
		|| substr('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_',
			((instr('0123456789abcdef', substr(rest, 2, 1)) - 1) % 4) * 16 + instr('0123456789abcdef', substr(rest, 3, 1)), 1)
	FROM hex WHERE rest != ''
), k(id, key) AS (SELECT id, substr(out, 1, 43) FROM hex WHERE rest = '')
SELECT t.`id`, 'cli', t.`name`, w.`user_id`, 'ep_', k.`key`, 1, 0, 0, t.`created_at`, t.`created_at`, json_object('workspaceId', t.`workspace_id`)
FROM `organization_tokens` t
JOIN k ON k.`id` = t.`id`
JOIN `loadout_workspaces` w ON w.`id` = t.`workspace_id`
WHERE t.`item_ids` IS NULL
UNION ALL
SELECT t.`id`, 'agent', t.`name`, t.`workspace_id`, 'ep_', k.`key`, 1, 0, 0, t.`created_at`, t.`created_at`, json_object('itemIds', json(t.`item_ids`))
FROM `organization_tokens` t
JOIN k ON k.`id` = t.`id`
WHERE t.`item_ids` IS NOT NULL
UNION ALL
SELECT t.`id`, 'skill', NULL, w.`user_id`, 'ep_', k.`key`, 1, 0, 0, t.`created_at`, t.`created_at`,
	json_object('workspaceId', t.`workspace_id`, 'itemId', t.`item_id`)
FROM `skill_tokens` t
JOIN k ON k.`id` = t.`id`
JOIN `loadout_workspaces` w ON w.`id` = t.`workspace_id`
UNION ALL
SELECT m.`id`, 'default', NULL, w.`user_id`, 'lo_', k.`key`, 1, 0, 0, m.`created_at`, m.`created_at`,
	json_object('machineId', m.`id`, 'workspaceId', m.`workspace_id`)
FROM `loadout_machines` m
JOIN k ON k.`id` = m.`id`
JOIN `loadout_workspaces` w ON w.`id` = m.`workspace_id`;
--> statement-breakpoint
UPDATE `loadout_machines` SET `token_hash` = `id` WHERE `id` IN (SELECT `id` FROM `apikey`);
--> statement-breakpoint
DELETE FROM `organization_tokens`;
--> statement-breakpoint
DELETE FROM `skill_tokens`;
--> statement-breakpoint
ALTER TABLE `loadout_machines` RENAME COLUMN `token_hash` TO `key_id`;--> statement-breakpoint
DROP INDEX `organization_tokens_workspace_idx`;--> statement-breakpoint
DROP INDEX `skill_tokens_workspace_idx`;--> statement-breakpoint
DROP INDEX `skill_tokens_item_idx`;--> statement-breakpoint
DROP TABLE `organization_tokens`;--> statement-breakpoint
DROP TABLE `skill_tokens`;