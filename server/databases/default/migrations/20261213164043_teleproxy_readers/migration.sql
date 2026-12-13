CREATE TABLE `teleproxy_readers` (
	`workspace_id` text PRIMARY KEY,
	`token_hash` text NOT NULL UNIQUE,
	CONSTRAINT `fk_teleproxy_readers_workspace_id_loadout_workspaces_id_fk` FOREIGN KEY (`workspace_id`) REFERENCES `loadout_workspaces`(`id`) ON DELETE CASCADE
);
