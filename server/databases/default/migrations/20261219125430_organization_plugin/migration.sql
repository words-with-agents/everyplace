ALTER TABLE `session` ADD `active_organization_id` text;
--> statement-breakpoint
-- Only the old worker supplies createdBy. Better Auth adds its own owner after the insert.
DROP TRIGGER `organization_library`;
--> statement-breakpoint
CREATE TRIGGER organization_library AFTER INSERT ON organization
BEGIN
  INSERT INTO loadout_workspaces (id, user_id, name, created_at)
  VALUES (NEW.id, NEW.id, NEW.slug, NEW.created_at);
  INSERT INTO member (id, organization_id, user_id, role, created_at)
  SELECT 'mb_' || lower(hex(randomblob(10))), NEW.id, json_extract(NEW.metadata, '$.createdBy'), 'owner', NEW.created_at
  WHERE json_type(NEW.metadata, '$.createdBy') = 'text';
END;
--> statement-breakpoint
-- The plugin refuses a second pending invitation itself, and an expired one stays pending, so the index would block a new invite.
DROP INDEX `pending_invitation`;
