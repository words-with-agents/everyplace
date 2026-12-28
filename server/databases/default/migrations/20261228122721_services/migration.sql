CREATE TABLE `services` (
	`id` text PRIMARY KEY,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`url` text NOT NULL,
	`tools` text,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_services_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `services_user_idx` ON `services` (`user_id`,`created_at`);