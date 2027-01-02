CREATE TABLE `skill_links` (
	`item_id` text PRIMARY KEY,
	`id` text NOT NULL UNIQUE,
	`version` integer NOT NULL,
	CONSTRAINT `fk_skill_links_item_id_items_id_fk` FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON DELETE CASCADE
);
