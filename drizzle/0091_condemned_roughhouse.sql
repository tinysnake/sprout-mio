PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_project_profile` (
	`project_id` text PRIMARY KEY NOT NULL,
	`git_remote` text,
	`default_branch` text DEFAULT 'main' NOT NULL,
	`work_directory` text,
	`global_skills_enabled` integer DEFAULT false NOT NULL,
	`environment_kind` text DEFAULT 'remote_machine' NOT NULL,
	`environment_settings_json` text DEFAULT '{"kind":"remote_machine"}' NOT NULL,
	`environment_revision` integer DEFAULT 1 NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "project_profile_environment_kind_check" CHECK("__new_project_profile"."environment_kind" IN ('remote_machine', 'localmachine', 'container', 'worktree')),
	CONSTRAINT "project_profile_global_skills_enabled_check" CHECK(typeof("__new_project_profile"."global_skills_enabled") = 'integer' AND "__new_project_profile"."global_skills_enabled" IN (0, 1)),
	CONSTRAINT "project_profile_environment_revision_check" CHECK(typeof("__new_project_profile"."environment_revision") = 'integer' AND "__new_project_profile"."environment_revision" >= 1),
	CONSTRAINT "project_profile_environment_settings_check" CHECK(json_valid("__new_project_profile"."environment_settings_json") AND json_type("__new_project_profile"."environment_settings_json") = 'object'),
	CONSTRAINT "project_profile_environment_settings_kind_check" CHECK(json_extract("__new_project_profile"."environment_settings_json", '$.kind') = "__new_project_profile"."environment_kind")
);
--> statement-breakpoint
INSERT INTO `__new_project_profile`("project_id", "git_remote", "default_branch", "work_directory", "global_skills_enabled", "environment_kind", "environment_settings_json", "environment_revision", "updated_at") SELECT "project_id", "git_remote", "default_branch", "work_directory", 0, "environment_kind", "environment_settings_json", "environment_revision", "updated_at" FROM `project_profile`;--> statement-breakpoint
DROP TABLE `project_profile`;--> statement-breakpoint
ALTER TABLE `__new_project_profile` RENAME TO `project_profile`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `project_profile_project_kind_unique` ON `project_profile` (`project_id`,`environment_kind`);