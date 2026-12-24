ALTER TABLE `agent_profile` ADD `chat_side_enabled` integer DEFAULT false NOT NULL CONSTRAINT `agent_profile_chat_side_enabled_check` CHECK (`chat_side_enabled` IN (0, 1));--> statement-breakpoint
ALTER TABLE `agent_profile` ADD `chat_side_model` text;--> statement-breakpoint
ALTER TABLE `agent_profile` ADD `chat_side_effort` text;--> statement-breakpoint
UPDATE `agent_profile`
SET `chat_side_enabled` = 1,
    `chat_side_model` = `model`, `chat_side_effort` = `effort`,
    `model` = `brain_model`, `effort` = `brain_effort`
WHERE `purpose` = 'assistant';--> statement-breakpoint
ALTER TABLE `agent_profile` DROP COLUMN `brain_model`;--> statement-breakpoint
ALTER TABLE `agent_profile` DROP COLUMN `brain_effort`;--> statement-breakpoint
ALTER TABLE `agent_run` ADD `side` text DEFAULT 'working' NOT NULL CONSTRAINT `agent_run_side_check` CHECK (`side` IN ('working', 'chat'));--> statement-breakpoint
UPDATE `agent_run` AS run SET `side` = 'chat'
WHERE json_extract(run.`config_snapshot`, '$.purpose') = 'assistant'
   OR (run.`config_snapshot` IS NULL AND EXISTS (
     SELECT 1 FROM `agent_instance` AS instance
     JOIN `agent_profile` AS profile ON profile.`id` = instance.`agent_profile_id`
     WHERE instance.`id` = run.`instance_id` AND profile.`chat_side_enabled` = 1
   ));--> statement-breakpoint
ALTER TABLE `assistant_brain_attempt` ADD `side` text DEFAULT 'working' NOT NULL CONSTRAINT `assistant_brain_attempt_side_check` CHECK (`side` = 'working');--> statement-breakpoint
ALTER TABLE `remote_tool_grant` ADD `side` text DEFAULT 'working' NOT NULL CONSTRAINT `remote_tool_grant_side_check` CHECK (`side` IN ('working', 'chat'));--> statement-breakpoint
UPDATE `remote_tool_grant` SET `side` = 'chat' WHERE `purpose` = 'assistant';--> statement-breakpoint
ALTER TABLE `remote_tool_grant` DROP COLUMN `purpose`;
