PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_remote_tool_grant` (
	`id` text PRIMARY KEY NOT NULL,
	`secret_hash` text NOT NULL,
	`side` text DEFAULT 'working' NOT NULL,
	`user_id` text NOT NULL,
	`project_id` text NOT NULL,
	`chat_id` text NOT NULL,
	`instance_id` text NOT NULL,
	`run_id` text NOT NULL,
	`capabilities_json` text DEFAULT '[]' NOT NULL,
	`issued_at` integer NOT NULL,
	`revoked_at` integer,
	FOREIGN KEY (`project_id`,`user_id`) REFERENCES `project`(`id`,`created_by`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`,`instance_id`,`project_id`,`chat_id`) REFERENCES `agent_run`(`id`,`instance_id`,`project_id`,`chat_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "remote_tool_grant_side_check" CHECK("__new_remote_tool_grant"."side" IN ('working', 'chat')),
	CONSTRAINT "remote_tool_grant_capabilities_check" CHECK(json_valid("__new_remote_tool_grant"."capabilities_json") AND json_type("__new_remote_tool_grant"."capabilities_json") = 'array'),
	CONSTRAINT "remote_tool_grant_check_2" CHECK(length(secret_hash)=64 AND secret_hash NOT GLOB '*[^0-9a-f]*'),
	CONSTRAINT "remote_tool_grant_check_4" CHECK(typeof(issued_at)='integer' AND issued_at>=0),
	CONSTRAINT "remote_tool_grant_check_6" CHECK(revoked_at IS NULL OR (typeof(revoked_at)='integer' AND revoked_at>=issued_at))
);
--> statement-breakpoint
INSERT INTO `__new_remote_tool_grant`("id", "secret_hash", "side", "user_id", "project_id", "chat_id", "instance_id", "run_id", "capabilities_json", "issued_at", "revoked_at") SELECT "id", "secret_hash", "side", "user_id", "project_id", "chat_id", "instance_id", "run_id", "capabilities_json", "issued_at", "revoked_at" FROM `remote_tool_grant`;--> statement-breakpoint
DROP TABLE `remote_tool_grant`;--> statement-breakpoint
ALTER TABLE `__new_remote_tool_grant` RENAME TO `remote_tool_grant`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `remote_tool_grant_secret_hash_unique` ON `remote_tool_grant` (`secret_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `remote_tool_grant_mcp_session_unique` ON `remote_tool_grant` (`id`,`run_id`,`instance_id`,`project_id`,`chat_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `remote_tool_grant_run_id_unique` ON `remote_tool_grant` (`run_id`);