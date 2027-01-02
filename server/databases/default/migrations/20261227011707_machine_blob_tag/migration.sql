-- One 12-char digest or dirty sentinel ('!' || 16 hex chars) per computer, overwritten lazily on read.
ALTER TABLE `machines` ADD `blob_tag` text;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `machines_blob_tag_dirty`;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `machines_blob_tag_dirty`
AFTER UPDATE OF `icon`, `setup`, `doctor`, `model_report`, `agent_files`, `discovery_id`, `tailscale` ON `machines`
WHEN NEW.`blob_tag` IS OLD.`blob_tag` AND (
  NEW.`icon` IS NOT OLD.`icon`
  OR NEW.`setup` IS NOT OLD.`setup`
  OR NEW.`doctor` IS NOT OLD.`doctor`
  OR NEW.`model_report` IS NOT OLD.`model_report`
  OR NEW.`agent_files` IS NOT OLD.`agent_files`
  OR (NEW.`discovery_id` IS NOT NULL) <> (OLD.`discovery_id` IS NOT NULL)
  OR NEW.`tailscale` IS NOT OLD.`tailscale`
)
BEGIN
  UPDATE `machines` SET `blob_tag` = '!' || hex(randomblob(8)) WHERE `id` = NEW.`id`;
END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `machines_blob_tag_insert`;
--> statement-breakpoint
-- Newly paired computers start with all 7 blob inputs NULL, matching the constant empty digest (`mQH0o01PX-X8`).
CREATE TRIGGER IF NOT EXISTS `machines_blob_tag_insert`
AFTER INSERT ON `machines`
WHEN NEW.`blob_tag` IS NULL
  AND NEW.`icon` IS NULL
  AND NEW.`setup` IS NULL
  AND NEW.`doctor` IS NULL
  AND NEW.`model_report` IS NULL
  AND NEW.`agent_files` IS NULL
  AND NEW.`discovery_id` IS NULL
  AND NEW.`tailscale` IS NULL
BEGIN
  UPDATE `machines` SET `blob_tag` = 'mQH0o01PX-X8' WHERE `id` = NEW.`id`;
END;
