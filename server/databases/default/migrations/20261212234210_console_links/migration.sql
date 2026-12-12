CREATE TABLE `console_links` (
	`id` text PRIMARY KEY,
	`user_id` text NOT NULL UNIQUE,
	`user_email` text NOT NULL,
	`console_email` text NOT NULL,
	`console_id` text UNIQUE,
	`expires_at` integer NOT NULL,
	CONSTRAINT `fk_console_links_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
