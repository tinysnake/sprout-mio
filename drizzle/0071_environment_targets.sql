CREATE TABLE `environment` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`host_id` text NOT NULL,
	`host_scope` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`host_id`,`host_scope`) REFERENCES `environment_host`(`id`,`scope`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "environment_kind_host_check" CHECK(("environment"."kind" = 'remote_machine' AND "environment"."host_scope" = 'worker') OR ("environment"."kind" IN ('localmachine', 'worktree') AND "environment"."host_scope" = 'local') OR ("environment"."kind" = 'container'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `environment_id_kind_unique` ON `environment` (`id`,`kind`);--> statement-breakpoint
CREATE UNIQUE INDEX `environment_id_host_unique` ON `environment` (`id`,`host_id`);--> statement-breakpoint
CREATE TABLE `environment_boundary` (
	`environment_id` text PRIMARY KEY NOT NULL,
	`host_id` text NOT NULL,
	`boundary_key` text NOT NULL,
	`claimed_at` integer NOT NULL,
	FOREIGN KEY (`environment_id`,`host_id`) REFERENCES `environment`(`id`,`host_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "environment_boundary_key_check" CHECK(length(trim("environment_boundary"."boundary_key")) > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `environment_boundary_host_key_unique` ON `environment_boundary` (`host_id`,`boundary_key`);--> statement-breakpoint
CREATE TABLE `environment_host` (
	`id` text PRIMARY KEY NOT NULL,
	`scope` text NOT NULL,
	`machine_id` text,
	`identity_key` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`machine_id`) REFERENCES `machine`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "environment_host_scope_check" CHECK(("environment_host"."scope" = 'local' AND "environment_host"."machine_id" IS NULL) OR ("environment_host"."scope" = 'worker' AND "environment_host"."machine_id" IS NOT NULL)),
	CONSTRAINT "environment_host_identity_check" CHECK(length(trim("environment_host"."identity_key")) > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `environment_host_id_scope_unique` ON `environment_host` (`id`,`scope`);--> statement-breakpoint
CREATE UNIQUE INDEX `environment_host_machine_unique` ON `environment_host` (`machine_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `environment_host_identity_unique` ON `environment_host` (`identity_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `environment_host_one_local` ON `environment_host` (`scope`) WHERE "environment_host"."scope" = 'local';--> statement-breakpoint
CREATE TABLE `environment_resource` (
	`environment_id` text NOT NULL,
	`incarnation` integer NOT NULL,
	`state` text NOT NULL,
	`provider_ref` text,
	`settings_snapshot` text,
	`profile_revision` integer NOT NULL,
	`created_at` integer NOT NULL,
	`changed_at` integer NOT NULL,
	PRIMARY KEY(`environment_id`, `incarnation`),
	FOREIGN KEY (`environment_id`) REFERENCES `environment`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "environment_resource_incarnation_check" CHECK(typeof("environment_resource"."incarnation") = 'integer' AND "environment_resource"."incarnation" >= 1),
	CONSTRAINT "environment_resource_profile_revision_check" CHECK(typeof("environment_resource"."profile_revision") = 'integer' AND "environment_resource"."profile_revision" >= 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `environment_resource_live_unique` ON `environment_resource` (`environment_id`) WHERE "environment_resource"."state" IN ('creating', 'ready', 'retained');--> statement-breakpoint
CREATE TABLE `project_environment` (
	`project_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`kind` text NOT NULL,
	`active_kind` text,
	`slot_key` text NOT NULL,
	`created_by` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`revision` integer NOT NULL,
	`config` text DEFAULT '{}' NOT NULL,
	`attached_at` integer NOT NULL,
	`retired_at` integer,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`project_id`, `environment_id`),
	FOREIGN KEY (`project_id`,`created_by`) REFERENCES `project`(`id`,`created_by`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`environment_id`,`kind`) REFERENCES `environment`(`id`,`kind`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`,`active_kind`) REFERENCES `project_profile`(`project_id`,`environment_kind`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "project_environment_slot_check" CHECK(length(trim("project_environment"."slot_key")) > 0),
	CONSTRAINT "project_environment_revision_check" CHECK(typeof("project_environment"."revision") = 'integer' AND "project_environment"."revision" BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "project_environment_active_check" CHECK(("project_environment"."retired_at" IS NULL AND "project_environment"."active_kind" IS NOT NULL AND "project_environment"."active_kind" = "project_environment"."kind") OR ("project_environment"."retired_at" IS NOT NULL AND "project_environment"."active_kind" IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `project_environment_environment_unique` ON `project_environment` (`environment_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `project_environment_project_slot_unique` ON `project_environment` (`project_id`,`slot_key`) WHERE "project_environment"."retired_at" IS NULL;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_project_profile` (
	`project_id` text PRIMARY KEY NOT NULL,
	`git_remote` text,
	`default_branch` text DEFAULT 'main' NOT NULL,
	`work_directory` text,
	`environment_kind` text DEFAULT 'remote_machine' NOT NULL,
	`environment_settings_json` text DEFAULT '{"kind":"remote_machine"}' NOT NULL,
	`environment_revision` integer DEFAULT 1 NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "project_profile_environment_kind_check" CHECK("__new_project_profile"."environment_kind" IN ('remote_machine', 'localmachine', 'container', 'worktree')),
	CONSTRAINT "project_profile_environment_revision_check" CHECK(typeof("__new_project_profile"."environment_revision") = 'integer' AND "__new_project_profile"."environment_revision" >= 1),
	CONSTRAINT "project_profile_environment_settings_check" CHECK(json_valid("__new_project_profile"."environment_settings_json") AND json_type("__new_project_profile"."environment_settings_json") = 'object'),
	CONSTRAINT "project_profile_environment_settings_kind_check" CHECK(json_extract("__new_project_profile"."environment_settings_json", '$.kind') = "__new_project_profile"."environment_kind")
);
--> statement-breakpoint
INSERT INTO `__new_project_profile`("project_id", "git_remote", "default_branch", "work_directory", "environment_kind", "environment_settings_json", "environment_revision", "updated_at") SELECT "project_id", "git_remote", "default_branch", "work_directory", 'remote_machine', '{"kind":"remote_machine"}', 1, "updated_at" FROM `project_profile`;--> statement-breakpoint
DROP TABLE `project_profile`;--> statement-breakpoint
ALTER TABLE `__new_project_profile` RENAME TO `project_profile`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `project_profile_project_kind_unique` ON `project_profile` (`project_id`,`environment_kind`);--> statement-breakpoint
INSERT INTO `environment_host` (`id`, `scope`, `machine_id`, `identity_key`, `created_at`, `updated_at`)
SELECT 'eh_' || substr(`id`, 5), 'worker', `id`, 'machine:' || `id`, `created_at`, `updated_at` FROM `machine`;--> statement-breakpoint
INSERT INTO `environment` (`id`, `kind`, `host_id`, `host_scope`, `created_at`)
SELECT 'env_' || substr(`machine_id`, 5, 8) || substr(`project_id`, 5, 8), 'remote_machine', 'eh_' || substr(`machine_id`, 5, 8), 'worker', `created_at` FROM `project_machine`;--> statement-breakpoint
INSERT INTO `project_environment` (`project_id`, `environment_id`, `kind`, `active_kind`, `slot_key`, `created_by`, `description`, `revision`, `config`, `attached_at`, `retired_at`, `updated_at`)
SELECT `project_id`, 'env_' || substr(`machine_id`, 5, 8) || substr(`project_id`, 5, 8), 'remote_machine', 'remote_machine', 'eh_' || substr(`machine_id`, 5, 8), `created_by`, `description`, `revision`, '{}', `created_at`, NULL, `updated_at` FROM `project_machine`;