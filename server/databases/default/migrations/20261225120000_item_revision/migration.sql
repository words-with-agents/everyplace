-- The workspace revision at an item's last write, so a dashboard that holds an older revision reads only what changed.
-- One value per item, overwritten on each write. Items written before this migration start at their workspace's
-- revision, so a dashboard that last read an older revision gets them all once.
ALTER TABLE `items` ADD `revision` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
DROP TRIGGER `item_revision_insert`;
--> statement-breakpoint
CREATE TRIGGER item_revision_insert AFTER INSERT ON items
BEGIN
  UPDATE workspaces SET revision = revision + 1 WHERE id = NEW.workspace_id;
  UPDATE items SET revision = (SELECT revision FROM workspaces WHERE id = NEW.workspace_id) WHERE id = NEW.id;
END;
--> statement-breakpoint
DROP TRIGGER `item_revision_update`;
--> statement-breakpoint
UPDATE `items` SET `revision` = (SELECT `revision` FROM `workspaces` WHERE `workspaces`.`id` = `items`.`workspace_id`);
--> statement-breakpoint
-- The stamp is itself an update of the item: it changes `revision`, so it does not count as a second write.
CREATE TRIGGER item_revision_update AFTER UPDATE ON items WHEN NEW.revision = OLD.revision
BEGIN
  UPDATE workspaces SET revision = revision + 1 WHERE id = NEW.workspace_id;
  UPDATE items SET revision = (SELECT revision FROM workspaces WHERE id = NEW.workspace_id) WHERE id = NEW.id;
END;
