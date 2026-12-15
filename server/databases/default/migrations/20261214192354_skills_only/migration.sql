ALTER TABLE `loadout_machines` ADD `skills_only` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `loadout_pairings` ADD `skills_only` integer DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE TRIGGER machine_sync_scope AFTER UPDATE OF skills_only ON loadout_machines
WHEN OLD.skills_only <> NEW.skills_only
BEGIN
  UPDATE loadout_workspaces SET revision = revision + 1 WHERE id = NEW.workspace_id;
END;
--> statement-breakpoint
-- Refresh cached connection lists on computers that already opted out in both agents.
UPDATE loadout_workspaces SET revision = revision + 1 WHERE id IN (
  SELECT i.workspace_id FROM loadout_items i JOIN skill_exclusions e ON e.item_id = i.id
  WHERE i.kind = 'connection' AND e.agent IN ('claude', 'codex')
  GROUP BY i.workspace_id, e.machine_id, e.item_id HAVING count(*) = 2
);
