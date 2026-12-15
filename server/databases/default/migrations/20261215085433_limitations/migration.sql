CREATE TABLE `direct_limitations` (
	`id` integer PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`at` integer NOT NULL,
	`report` text NOT NULL,
	CONSTRAINT `fk_direct_limitations_workspace_id_loadout_workspaces_id_fk` FOREIGN KEY (`workspace_id`) REFERENCES `loadout_workspaces`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `limitation_days` (
	`machine_id` text NOT NULL,
	`day` text NOT NULL,
	`updated_at` integer NOT NULL,
	`rows` text NOT NULL,
	CONSTRAINT `limitation_days_pk` PRIMARY KEY(`machine_id`, `day`),
	CONSTRAINT `fk_limitation_days_machine_id_loadout_machines_id_fk` FOREIGN KEY (`machine_id`) REFERENCES `loadout_machines`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `direct_limitations_workspace_at_idx` ON `direct_limitations` (`workspace_id`,`at`);--> statement-breakpoint
CREATE INDEX `direct_limitations_at_idx` ON `direct_limitations` (`at`);--> statement-breakpoint
CREATE INDEX `limitation_days_day_idx` ON `limitation_days` (`day`);