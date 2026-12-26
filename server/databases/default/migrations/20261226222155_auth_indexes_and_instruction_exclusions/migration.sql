CREATE INDEX IF NOT EXISTS `account_provider_account_idx` ON `account` (`provider_id`,`account_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `device_code_user_id_idx` ON `device_code` (`user_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `verification_expires_at_idx` ON `verification` (`expires_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `invitation_pending_email_idx` ON `invitation` (`email`,`expires_at`) WHERE "invitation"."status" = 'pending';
--> statement-breakpoint
-- Only instructions read automatic=1 rows in skill_exclusions; skills and connections use target_defaults and opt_in directly.
DROP TRIGGER IF EXISTS `skill_choose_computers`;
--> statement-breakpoint
CREATE TRIGGER skill_choose_computers AFTER INSERT ON items WHEN NEW.kind = 'instruction' AND NEW.opt_in
BEGIN
  INSERT INTO skill_exclusions(machine_id, item_id, agent, automatic)
  SELECT id, NEW.id, 'codex', true FROM machines WHERE workspace_id = NEW.workspace_id
  UNION ALL SELECT id, NEW.id, 'claude', true FROM machines WHERE workspace_id = NEW.workspace_id
  UNION ALL SELECT id, NEW.id, 'gemini', true FROM machines WHERE workspace_id = NEW.workspace_id
  UNION ALL SELECT id, NEW.id, 'antigravity', true FROM machines WHERE workspace_id = NEW.workspace_id;
END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `skill_choose_new_computer`;
--> statement-breakpoint
CREATE TRIGGER skill_choose_new_computer AFTER INSERT ON machines
BEGIN
  INSERT INTO skill_exclusions(machine_id, item_id, agent, automatic)
  SELECT NEW.id, id, 'codex', true FROM items WHERE workspace_id = NEW.workspace_id AND kind = 'instruction' AND opt_in
  UNION ALL SELECT NEW.id, id, 'claude', true FROM items WHERE workspace_id = NEW.workspace_id AND kind = 'instruction' AND opt_in
  UNION ALL SELECT NEW.id, id, 'gemini', true FROM items WHERE workspace_id = NEW.workspace_id AND kind = 'instruction' AND opt_in
  UNION ALL SELECT NEW.id, id, 'antigravity', true FROM items WHERE workspace_id = NEW.workspace_id AND kind = 'instruction' AND opt_in;
END;
--> statement-breakpoint
DELETE FROM `skill_exclusions` WHERE `automatic` = 1 AND `item_id` IN (SELECT `id` FROM `items` WHERE `kind` <> 'instruction');
