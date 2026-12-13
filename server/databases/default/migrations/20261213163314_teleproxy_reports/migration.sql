CREATE TABLE `teleproxy_reports` (
	`machine_id` text PRIMARY KEY,
	`snapshot` text NOT NULL,
	`updated_at` integer NOT NULL,
	`accounts` text NOT NULL,
	`reset` text,
	CONSTRAINT `fk_teleproxy_reports_machine_id_loadout_machines_id_fk` FOREIGN KEY (`machine_id`) REFERENCES `loadout_machines`(`id`) ON DELETE CASCADE
);
