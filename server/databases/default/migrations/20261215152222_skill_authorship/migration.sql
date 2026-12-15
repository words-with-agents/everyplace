CREATE TABLE `skill_activity` (
	`id` integer PRIMARY KEY,
	`item_id` text NOT NULL,
	`version` integer NOT NULL,
	`event` text NOT NULL,
	CONSTRAINT `fk_skill_activity_item_id_loadout_items_id_fk` FOREIGN KEY (`item_id`) REFERENCES `loadout_items`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE `loadout_items` ADD `authorship` text;--> statement-breakpoint
ALTER TABLE `skill_proposals` ADD `authorship` text;--> statement-breakpoint
CREATE INDEX `skill_activity_item` ON `skill_activity` (`item_id`,`id`);
--> statement-breakpoint
CREATE TRIGGER skill_created AFTER INSERT ON loadout_items WHEN NEW.authorship IS NOT NULL
BEGIN
  INSERT INTO skill_activity(item_id, version, event) VALUES (NEW.id, NEW.version, NEW.authorship);
END;
--> statement-breakpoint
CREATE TRIGGER skill_changed AFTER UPDATE OF authorship ON loadout_items WHEN NEW.authorship IS NOT NULL
BEGIN
  INSERT INTO skill_activity(item_id, version, event) VALUES (NEW.id, NEW.version, NEW.authorship);
END;
--> statement-breakpoint
CREATE TRIGGER skill_proposed AFTER INSERT ON skill_proposals WHEN NEW.authorship IS NOT NULL
BEGIN
  INSERT INTO skill_activity(item_id, version, event) VALUES (NEW.item_id, NEW.version, NEW.authorship);
END;
