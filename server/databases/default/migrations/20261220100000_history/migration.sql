CREATE TABLE `history` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`at` integer NOT NULL,
	`type` text NOT NULL,
	`v` integer DEFAULT 1 NOT NULL,
	`subject` text,
	`label` text,
	`actor` text NOT NULL,
	`machine_id` text,
	`data` text NOT NULL,
	`bytes` integer NOT NULL,
	CONSTRAINT `fk_history_workspace_id_workspaces_id_fk` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `history_usage` (
	`workspace_id` text PRIMARY KEY,
	`bytes` integer DEFAULT 0 NOT NULL,
	`rows` integer DEFAULT 0 NOT NULL,
	CONSTRAINT `fk_history_usage_workspace_id_workspaces_id_fk` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `history_workspace_idx` ON `history` (`workspace_id`,`id`);--> statement-breakpoint
CREATE INDEX `history_subject_idx` ON `history` (`workspace_id`,`subject`,`id`);--> statement-breakpoint
CREATE INDEX `history_type_idx` ON `history` (`workspace_id`,`type`,`id`);