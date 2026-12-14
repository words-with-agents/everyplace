ALTER TABLE loadout_items ADD read_preference text;
--> statement-breakpoint
ALTER TABLE skill_exclusions ADD automatic integer DEFAULT false NOT NULL;
--> statement-breakpoint
DROP TRIGGER skill_choose_computers;
--> statement-breakpoint
DROP TRIGGER skill_choose_new_computer;
--> statement-breakpoint
CREATE TRIGGER skill_choose_computers AFTER INSERT ON loadout_items WHEN NEW.opt_in
BEGIN
  INSERT INTO skill_exclusions(machine_id, item_id, agent, automatic)
  SELECT id, NEW.id, 'codex', true FROM loadout_machines WHERE workspace_id = NEW.workspace_id
  UNION ALL SELECT id, NEW.id, 'claude', true FROM loadout_machines WHERE workspace_id = NEW.workspace_id
  UNION ALL SELECT id, NEW.id, 'gemini', true FROM loadout_machines WHERE workspace_id = NEW.workspace_id AND NEW.kind = 'instruction'
  UNION ALL SELECT id, NEW.id, 'antigravity', true FROM loadout_machines WHERE workspace_id = NEW.workspace_id AND NEW.kind = 'instruction';
END;
--> statement-breakpoint
CREATE TRIGGER skill_choose_new_computer AFTER INSERT ON loadout_machines
BEGIN
  INSERT INTO skill_exclusions(machine_id, item_id, agent, automatic)
  SELECT NEW.id, id, 'codex', true FROM loadout_items WHERE workspace_id = NEW.workspace_id AND opt_in
  UNION ALL SELECT NEW.id, id, 'claude', true FROM loadout_items WHERE workspace_id = NEW.workspace_id AND opt_in
  UNION ALL SELECT NEW.id, id, 'gemini', true FROM loadout_items WHERE workspace_id = NEW.workspace_id AND opt_in AND kind = 'instruction'
  UNION ALL SELECT NEW.id, id, 'antigravity', true FROM loadout_items WHERE workspace_id = NEW.workspace_id AND opt_in AND kind = 'instruction';
END;
--> statement-breakpoint
CREATE TRIGGER connection_inventory_revision_insert AFTER INSERT ON connection_inventory
WHEN EXISTS (SELECT 1 FROM loadout_items WHERE workspace_id = NEW.workspace_id AND read_preference IS NOT NULL)
BEGIN
  UPDATE loadout_workspaces SET revision = revision + 1 WHERE id = NEW.workspace_id;
END;
--> statement-breakpoint
CREATE TRIGGER connection_inventory_revision_update AFTER UPDATE OF apps ON connection_inventory
WHEN OLD.apps <> NEW.apps AND EXISTS (SELECT 1 FROM loadout_items WHERE workspace_id = NEW.workspace_id AND read_preference IS NOT NULL)
BEGIN
  UPDATE loadout_workspaces SET revision = revision + 1 WHERE id = NEW.workspace_id;
END;
