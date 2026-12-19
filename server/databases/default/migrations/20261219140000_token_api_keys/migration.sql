-- Move CLI, agent and skill tokens into the api-key plugin, as 20261219125422_machine_api_keys moved computer tokens:
-- both store SHA-256 of the token, ours as hex and the plugin's as unpadded base64url, so the hex is re-encoded 3 digits
-- (12 bits, 2 characters) at a time. Each key keeps its token's id. The migrated rows leave both tables, which stay for
-- one release so tokens the old release mints during the deploy still work. The next release moves the rest and drops them.
CREATE TABLE `token_key_migration` (`id` text PRIMARY KEY, `key` text NOT NULL);
--> statement-breakpoint
INSERT INTO `token_key_migration` (`id`, `key`)
WITH RECURSIVE hex(id, rest, out) AS (
	SELECT `id`, `token_hash` || '00', '' FROM (
		SELECT `id`, `token_hash` FROM `organization_tokens` UNION ALL SELECT `id`, `token_hash` FROM `skill_tokens`
	)
	WHERE length(`token_hash`) = 64 AND `token_hash` NOT GLOB '*[^0-9a-f]*'
	UNION ALL
	SELECT id, substr(rest, 4), out
		|| substr('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_',
			(instr('0123456789abcdef', substr(rest, 1, 1)) - 1) * 4 + (instr('0123456789abcdef', substr(rest, 2, 1)) - 1) / 4 + 1, 1)
		|| substr('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_',
			((instr('0123456789abcdef', substr(rest, 2, 1)) - 1) % 4) * 16 + instr('0123456789abcdef', substr(rest, 3, 1)), 1)
	FROM hex WHERE rest != ''
)
SELECT id, substr(out, 1, 43) FROM hex WHERE rest = '';
--> statement-breakpoint
-- A token without items is a CLI token, owned by its profile's owner; one with items is an organization's agent token.
INSERT INTO `apikey` (`id`, `config_id`, `name`, `reference_id`, `prefix`, `key`, `enabled`, `rate_limit_enabled`, `request_count`, `created_at`, `updated_at`, `metadata`)
SELECT t.`id`, 'cli', t.`name`, w.`user_id`, 'ep_', k.`key`, 1, 0, 0, t.`created_at`, t.`created_at`, json_object('workspaceId', t.`workspace_id`)
FROM `organization_tokens` t
JOIN `token_key_migration` k ON k.`id` = t.`id`
JOIN `loadout_workspaces` w ON w.`id` = t.`workspace_id`
WHERE t.`item_ids` IS NULL;
--> statement-breakpoint
INSERT INTO `apikey` (`id`, `config_id`, `name`, `reference_id`, `prefix`, `key`, `enabled`, `rate_limit_enabled`, `request_count`, `created_at`, `updated_at`, `metadata`)
SELECT t.`id`, 'agent', t.`name`, t.`workspace_id`, 'ep_', k.`key`, 1, 0, 0, t.`created_at`, t.`created_at`, json_object('itemIds', json(t.`item_ids`))
FROM `organization_tokens` t
JOIN `token_key_migration` k ON k.`id` = t.`id`
WHERE t.`item_ids` IS NOT NULL;
--> statement-breakpoint
INSERT INTO `apikey` (`id`, `config_id`, `reference_id`, `prefix`, `key`, `enabled`, `rate_limit_enabled`, `request_count`, `created_at`, `updated_at`, `metadata`)
SELECT t.`id`, 'skill', w.`user_id`, 'ep_', k.`key`, 1, 0, 0, t.`created_at`, t.`created_at`,
	json_object('workspaceId', t.`workspace_id`, 'itemId', t.`item_id`)
FROM `skill_tokens` t
JOIN `token_key_migration` k ON k.`id` = t.`id`
JOIN `loadout_workspaces` w ON w.`id` = t.`workspace_id`;
--> statement-breakpoint
DELETE FROM `organization_tokens` WHERE `id` IN (SELECT `id` FROM `apikey`);
--> statement-breakpoint
DELETE FROM `skill_tokens` WHERE `id` IN (SELECT `id` FROM `apikey`);
--> statement-breakpoint
DROP TABLE `token_key_migration`;
