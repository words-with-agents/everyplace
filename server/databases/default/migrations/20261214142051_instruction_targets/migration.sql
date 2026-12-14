-- The skill_choose_* triggers already cover Codex and Claude for every opt-in item.
CREATE TRIGGER instruction_choose_computers AFTER INSERT ON loadout_items
WHEN NEW.opt_in AND NEW.kind = 'instruction'
BEGIN
  INSERT INTO skill_exclusions(machine_id, item_id, agent)
  SELECT id, NEW.id, 'gemini' FROM loadout_machines WHERE workspace_id = NEW.workspace_id
  UNION ALL SELECT id, NEW.id, 'antigravity' FROM loadout_machines WHERE workspace_id = NEW.workspace_id;
END;
--> statement-breakpoint
CREATE TRIGGER instruction_choose_new_computer AFTER INSERT ON loadout_machines
BEGIN
  INSERT INTO skill_exclusions(machine_id, item_id, agent)
  SELECT NEW.id, id, 'gemini' FROM loadout_items WHERE workspace_id = NEW.workspace_id AND opt_in AND kind = 'instruction'
  UNION ALL SELECT NEW.id, id, 'antigravity' FROM loadout_items WHERE workspace_id = NEW.workspace_id AND opt_in AND kind = 'instruction';
END;
