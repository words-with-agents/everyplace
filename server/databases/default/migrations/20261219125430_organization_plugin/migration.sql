ALTER TABLE `session` ADD `active_organization_id` text;
--> statement-breakpoint
-- Better Auth's organization plugin now adds the creator as the owner member, so the trigger only opens the library.
DROP TRIGGER `organization_library`;
--> statement-breakpoint
CREATE TRIGGER organization_library AFTER INSERT ON organization
BEGIN
  INSERT INTO loadout_workspaces (id, user_id, name, created_at)
  VALUES (NEW.id, NEW.id, NEW.slug, NEW.created_at);
END;
--> statement-breakpoint
-- The plugin refuses a second pending invitation itself, and an expired one stays pending, so the index would block a new invite.
DROP INDEX `pending_invitation`;
