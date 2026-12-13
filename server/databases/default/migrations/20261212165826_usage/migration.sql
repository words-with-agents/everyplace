CREATE TABLE `loadout_usage` (
	`machine_id` text NOT NULL,
	`day` text NOT NULL,
	`updated_at` integer NOT NULL,
	`rows` text NOT NULL,
	CONSTRAINT `loadout_usage_pk` PRIMARY KEY(`machine_id`, `day`),
	CONSTRAINT `fk_loadout_usage_machine_id_loadout_machines_id_fk` FOREIGN KEY (`machine_id`) REFERENCES `loadout_machines`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `loadout_usage_day_idx` ON `loadout_usage` (`day`);
