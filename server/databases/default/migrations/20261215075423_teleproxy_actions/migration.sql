CREATE TABLE `teleproxy_actions` (
	`workspace_id` text NOT NULL,
	`machine_id` text NOT NULL,
	`repository_id` text NOT NULL,
	`repository` text NOT NULL,
	`owner_id` text NOT NULL,
	`workflow` text NOT NULL,
	`branch` text NOT NULL,
	`last_run_id` text,
	`last_used_at` integer,
	CONSTRAINT `teleproxy_actions_pk` PRIMARY KEY(`workspace_id`, `repository_id`),
	CONSTRAINT `fk_teleproxy_actions_workspace_id_loadout_workspaces_id_fk` FOREIGN KEY (`workspace_id`) REFERENCES `loadout_workspaces`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_teleproxy_actions_machine_id_loadout_machines_id_fk` FOREIGN KEY (`machine_id`) REFERENCES `loadout_machines`(`id`) ON DELETE CASCADE
);
