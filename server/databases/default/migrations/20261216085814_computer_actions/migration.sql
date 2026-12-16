CREATE TABLE `computer_actions` (
	`machine_id` text NOT NULL,
	`id` text NOT NULL,
	`at` integer NOT NULL,
	`kind` text NOT NULL,
	`actor` text NOT NULL,
	`subject_kind` text NOT NULL,
	`subject` text NOT NULL,
	`cause` text,
	`outcome` text NOT NULL,
	`parent_id` text,
	`project` text,
	CONSTRAINT `computer_actions_pk` PRIMARY KEY(`machine_id`, `id`),
	CONSTRAINT `fk_computer_actions_machine_id_loadout_machines_id_fk` FOREIGN KEY (`machine_id`) REFERENCES `loadout_machines`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE `loadout_machines` ADD `actions_epoch` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `computer_actions_machine_at_idx` ON `computer_actions` (`machine_id`,`at`);