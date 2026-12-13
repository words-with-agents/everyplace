CREATE TABLE `computer_sessions` (
	`machine_id` text NOT NULL,
	`id` text NOT NULL,
	`updated_at` integer NOT NULL,
	`epoch` integer NOT NULL,
	`details` text NOT NULL,
	`answer` text,
	CONSTRAINT `computer_sessions_pk` PRIMARY KEY(`machine_id`, `id`),
	CONSTRAINT `fk_computer_sessions_machine_id_loadout_machines_id_fk` FOREIGN KEY (`machine_id`) REFERENCES `loadout_machines`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE `loadout_machines` ADD `icon` text;--> statement-breakpoint
ALTER TABLE `loadout_machines` ADD `activity_epoch` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `computer_sessions_updated_idx` ON `computer_sessions` (`updated_at`);
