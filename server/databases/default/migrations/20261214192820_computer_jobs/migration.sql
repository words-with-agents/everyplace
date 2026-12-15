CREATE TABLE `computer_jobs` (
	`machine_id` text PRIMARY KEY,
	`epoch` integer DEFAULT 0 NOT NULL,
	`reported_at` integer,
	`report` text,
	CONSTRAINT `fk_computer_jobs_machine_id_loadout_machines_id_fk` FOREIGN KEY (`machine_id`) REFERENCES `loadout_machines`(`id`) ON DELETE CASCADE
);
