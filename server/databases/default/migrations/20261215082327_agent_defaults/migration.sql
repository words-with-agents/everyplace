ALTER TABLE `loadout_items` ADD `target_defaults` text;--> statement-breakpoint
ALTER TABLE `skill_exclusions` ADD `enabled` integer DEFAULT false NOT NULL;
--> statement-breakpoint
-- An absent exclusion on a previously opted-in skill meant an explicit install.
INSERT INTO skill_exclusions(machine_id, item_id, agent, enabled)
SELECT m.id, i.id, a.agent, true
FROM loadout_items i JOIN loadout_machines m ON m.workspace_id = i.workspace_id
CROSS JOIN (SELECT 'codex' AS agent UNION ALL SELECT 'claude') a
WHERE i.kind = 'skill' AND i.opt_in
ON CONFLICT DO NOTHING;
--> statement-breakpoint
CREATE TRIGGER skill_override_update AFTER UPDATE OF enabled, automatic ON skill_exclusions
WHEN OLD.enabled <> NEW.enabled OR OLD.automatic <> NEW.automatic
BEGIN
  UPDATE loadout_workspaces SET revision = revision + 1
  WHERE id = (SELECT workspace_id FROM loadout_machines WHERE id = NEW.machine_id);
END;
