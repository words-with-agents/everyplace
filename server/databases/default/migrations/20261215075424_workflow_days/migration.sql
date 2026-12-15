CREATE TABLE `workflow_days` (
	`machine_id` text NOT NULL,
	`day` text NOT NULL,
	`updated_at` integer NOT NULL,
	`rows` text NOT NULL,
	CONSTRAINT `workflow_days_pk` PRIMARY KEY(`machine_id`, `day`),
	CONSTRAINT `fk_workflow_days_machine_id_loadout_machines_id_fk` FOREIGN KEY (`machine_id`) REFERENCES `loadout_machines`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `workflow_days_day_idx` ON `workflow_days` (`day`);
