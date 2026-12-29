PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_project_profile` (
	`project_id` text PRIMARY KEY NOT NULL,
	`git_remote` text,
	`default_branch` text DEFAULT 'main' NOT NULL,
	`work_directory` text,
	`global_skills_enabled` integer DEFAULT false NOT NULL,
	`browser_enabled` integer DEFAULT true NOT NULL,
	`environment_kind` text DEFAULT 'remote_machine' NOT NULL,
	`environment_settings_json` text DEFAULT '{"kind":"remote_machine"}' NOT NULL,
	`environment_revision` integer DEFAULT 1 NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "project_profile_environment_kind_check" CHECK("__new_project_profile"."environment_kind" IN ('remote_machine', 'localmachine', 'container', 'worktree')),
	CONSTRAINT "project_profile_global_skills_enabled_check" CHECK(typeof("__new_project_profile"."global_skills_enabled") = 'integer' AND "__new_project_profile"."global_skills_enabled" IN (0, 1)),
	CONSTRAINT "project_profile_browser_enabled_check" CHECK(typeof("__new_project_profile"."browser_enabled") = 'integer' AND "__new_project_profile"."browser_enabled" IN (0, 1)),
	CONSTRAINT "project_profile_environment_revision_check" CHECK(typeof("__new_project_profile"."environment_revision") = 'integer' AND "__new_project_profile"."environment_revision" >= 1),
	CONSTRAINT "project_profile_environment_settings_check" CHECK(json_valid("__new_project_profile"."environment_settings_json") AND json_type("__new_project_profile"."environment_settings_json") = 'object'),
	CONSTRAINT "project_profile_environment_settings_kind_check" CHECK(json_extract("__new_project_profile"."environment_settings_json", '$.kind') = "__new_project_profile"."environment_kind")
);
--> statement-breakpoint
INSERT INTO `__new_project_profile`("project_id", "git_remote", "default_branch", "work_directory", "global_skills_enabled", "browser_enabled", "environment_kind", "environment_settings_json", "environment_revision", "updated_at") SELECT "project_id", "git_remote", "default_branch", "work_directory", "global_skills_enabled", 1, "environment_kind", "environment_settings_json", "environment_revision", "updated_at" FROM `project_profile`;--> statement-breakpoint
DROP TABLE `project_profile`;--> statement-breakpoint
ALTER TABLE `__new_project_profile` RENAME TO `project_profile`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `project_profile_project_kind_unique` ON `project_profile` (`project_id`,`environment_kind`);--> statement-breakpoint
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
	`expires_at` integer NOT NULL,
	`revoked_at` integer,
	FOREIGN KEY (`project_id`,`user_id`) REFERENCES `project`(`id`,`created_by`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`,`instance_id`,`project_id`,`chat_id`) REFERENCES `agent_run`(`id`,`instance_id`,`project_id`,`chat_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "remote_tool_grant_side_check" CHECK("__new_remote_tool_grant"."side" IN ('working', 'chat')),
	CONSTRAINT "remote_tool_grant_capabilities_check" CHECK(json_valid("__new_remote_tool_grant"."capabilities_json") AND json_type("__new_remote_tool_grant"."capabilities_json") = 'array'),
	CONSTRAINT "remote_tool_grant_check_2" CHECK(length(secret_hash)=64 AND secret_hash NOT GLOB '*[^0-9a-f]*'),
	CONSTRAINT "remote_tool_grant_check_4" CHECK(typeof(issued_at)='integer' AND issued_at>=0),
	CONSTRAINT "remote_tool_grant_check_5" CHECK(typeof(expires_at)='integer' AND expires_at>issued_at),
	CONSTRAINT "remote_tool_grant_check_6" CHECK(revoked_at IS NULL OR (typeof(revoked_at)='integer' AND revoked_at>=issued_at))
);
--> statement-breakpoint
INSERT INTO `__new_remote_tool_grant`("id", "secret_hash", "side", "user_id", "project_id", "chat_id", "instance_id", "run_id", "capabilities_json", "issued_at", "expires_at", "revoked_at") SELECT "id", "secret_hash", "side", "user_id", "project_id", "chat_id", "instance_id", "run_id", '[]', "issued_at", "expires_at", "revoked_at" FROM `remote_tool_grant`;--> statement-breakpoint
DROP TABLE `remote_tool_grant`;--> statement-breakpoint
ALTER TABLE `__new_remote_tool_grant` RENAME TO `remote_tool_grant`;--> statement-breakpoint
CREATE UNIQUE INDEX `remote_tool_grant_secret_hash_unique` ON `remote_tool_grant` (`secret_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `remote_tool_grant_mcp_session_unique` ON `remote_tool_grant` (`id`,`run_id`,`instance_id`,`project_id`,`chat_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `remote_tool_grant_run_id_unique` ON `remote_tool_grant` (`run_id`);