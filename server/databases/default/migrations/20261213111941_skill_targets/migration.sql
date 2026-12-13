CREATE TABLE `skill_exclusions` (
	`machine_id` text NOT NULL,
	`item_id` text NOT NULL,
	`agent` text NOT NULL,
	CONSTRAINT `skill_exclusions_pk` PRIMARY KEY(`machine_id`, `item_id`, `agent`),
	CONSTRAINT `fk_skill_exclusions_machine_id_loadout_machines_id_fk` FOREIGN KEY (`machine_id`) REFERENCES `loadout_machines`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_skill_exclusions_item_id_loadout_items_id_fk` FOREIGN KEY (`item_id`) REFERENCES `loadout_items`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE `loadout_machines` ADD `skill_targets` integer DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE TRIGGER skill_exclusion_insert AFTER INSERT ON skill_exclusions
BEGIN
  UPDATE loadout_workspaces SET revision = revision + 1
  WHERE id = (SELECT workspace_id FROM loadout_machines WHERE id = NEW.machine_id);
END;
--> statement-breakpoint
CREATE TRIGGER skill_exclusion_delete AFTER DELETE ON skill_exclusions
WHEN EXISTS (SELECT 1 FROM loadout_items WHERE id = OLD.item_id)
BEGIN
  UPDATE loadout_workspaces SET revision = revision + 1
  WHERE id = (SELECT workspace_id FROM loadout_machines WHERE id = OLD.machine_id);
END;
