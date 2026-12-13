CREATE TABLE `connection_inventory` (
	`workspace_id` text PRIMARY KEY,
	`version` integer NOT NULL,
	`apps` text NOT NULL,
	CONSTRAINT `fk_connection_inventory_workspace_id_loadout_workspaces_id_fk` FOREIGN KEY (`workspace_id`) REFERENCES `loadout_workspaces`(`id`) ON DELETE CASCADE
);
