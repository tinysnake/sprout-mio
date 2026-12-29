PRAGMA foreign_keys=OFF;
--> statement-breakpoint
CREATE TABLE `__new_environment` (
	`project_id` text NOT NULL,
	`id` text NOT NULL,
	`kind` text NOT NULL,
	`host_id` text NOT NULL,
	`host_scope` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`project_id`, `id`),
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`host_id`,`host_scope`) REFERENCES `environment_host`(`id`,`scope`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "environment_kind_host_check" CHECK(("__new_environment"."kind" = 'remote_machine' AND "__new_environment"."host_scope" = 'worker') OR ("__new_environment"."kind" IN ('localmachine', 'worktree') AND "__new_environment"."host_scope" = 'local') OR ("__new_environment"."kind" = 'container'))
);;
--> statement-breakpoint
CREATE TABLE `__new_project_environment` (
	`project_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`kind` text NOT NULL,
	`created_by` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`revision` integer NOT NULL,
	`config` text DEFAULT '{}' NOT NULL,
	`attached_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`project_id`, `environment_id`),
	FOREIGN KEY (`project_id`,`created_by`) REFERENCES `project`(`id`,`created_by`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`,`environment_id`,`kind`) REFERENCES `environment`(`project_id`,`id`,`kind`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "project_environment_revision_check" CHECK(typeof("__new_project_environment"."revision") = 'integer' AND "__new_project_environment"."revision" BETWEEN 1 AND 9007199254740991)
);;
--> statement-breakpoint
CREATE TABLE `__new_environment_boundary` (
	`project_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`host_id` text NOT NULL,
	`boundary_key` text NOT NULL,
	`claimed_at` integer NOT NULL,
	PRIMARY KEY(`project_id`, `environment_id`),
	FOREIGN KEY (`project_id`,`environment_id`,`host_id`) REFERENCES `environment`(`project_id`,`id`,`host_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "environment_boundary_key_check" CHECK(length(trim("__new_environment_boundary"."boundary_key")) > 0)
);;
--> statement-breakpoint
CREATE TABLE `__new_environment_resource` (
	`project_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`incarnation` integer NOT NULL,
	`state` text NOT NULL,
	`provider_ref` text,
	`settings_snapshot` text,
	`profile_revision` integer NOT NULL,
	`created_at` integer NOT NULL,
	`changed_at` integer NOT NULL,
	PRIMARY KEY(`project_id`, `environment_id`, `incarnation`),
	FOREIGN KEY (`project_id`,`environment_id`) REFERENCES `environment`(`project_id`,`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "environment_resource_incarnation_check" CHECK(typeof("__new_environment_resource"."incarnation") = 'integer' AND "__new_environment_resource"."incarnation" >= 1),
	CONSTRAINT "environment_resource_profile_revision_check" CHECK(typeof("__new_environment_resource"."profile_revision") = 'integer' AND "__new_environment_resource"."profile_revision" >= 1)
);;
--> statement-breakpoint
CREATE TABLE `__new_local_execution` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`incarnation` integer NOT NULL,
	`authorization_generation` integer NOT NULL,
	`holder_instance_id` text NOT NULL,
	`run_id` text NOT NULL,
	`chat_id` text NOT NULL,
	`request_id` text NOT NULL,
	`payload_hash` text NOT NULL,
	`operation_json` text NOT NULL,
	`state` text NOT NULL,
	`result_json` text,
	`failure_reason` text,
	`created_at` integer NOT NULL,
	`dispatch_deadline_at` integer NOT NULL,
	`terminal_at` integer,
	`pid` integer,
	`pid_start` text,
	`process_group_id` integer,
	`cancel_id` text,
	`cancel_state` text,
	`cancel_signal_outcome` text,
	`cancel_failure_reason` text,
	`cancel_requested_at` integer,
	`cancel_delivered_at` integer,
	`cancel_exited_at` integer,
	FOREIGN KEY (`project_id`,`environment_id`) REFERENCES `project_environment`(`project_id`,`environment_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`,`environment_id`,`incarnation`) REFERENCES `environment_resource`(`project_id`,`environment_id`,`incarnation`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`,`holder_instance_id`,`project_id`,`chat_id`) REFERENCES `agent_run`(`id`,`instance_id`,`project_id`,`chat_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`,`environment_id`,`authorization_generation`,`holder_instance_id`) REFERENCES `lease_authorization`(`project_id`,`environment_id`,`generation`,`holder_instance_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "local_execution_check_1" CHECK(typeof(authorization_generation)='integer' AND authorization_generation BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "local_execution_check_2" CHECK(length(payload_hash)=64 AND payload_hash NOT GLOB '*[^0-9a-f]*'),
	CONSTRAINT "local_execution_check_3" CHECK(CASE WHEN json_valid(operation_json) THEN json_type(operation_json)='object' ELSE 0 END),
	CONSTRAINT "local_execution_incarnation_check" CHECK(typeof(incarnation)='integer' AND incarnation >= 1),
	CONSTRAINT "local_execution_check_4" CHECK(typeof(created_at)='integer' AND created_at>=0),
	CONSTRAINT "local_execution_check_5" CHECK(state IN ('queued','dispatched','running','draining','succeeded','failed','rejected','timed_out','unknown')),
	CONSTRAINT "local_execution_check_6" CHECK(dispatch_deadline_at>created_at AND typeof(dispatch_deadline_at)='integer'),
	CONSTRAINT "local_execution_check_7" CHECK((state IN ('queued','dispatched','running','draining') AND terminal_at IS NULL AND result_json IS NULL) OR
        (state IN ('succeeded','failed','rejected','timed_out','unknown') AND terminal_at IS NOT NULL AND result_json IS NOT NULL)),
	CONSTRAINT "local_execution_check_8" CHECK(failure_reason IS NULL OR failure_reason IN ('stale_generation','not_holder','authorization_revoked','cancelled','deadline','worker_lost','executor_error','capability_unavailable','directory_unavailable')),
	CONSTRAINT "local_execution_check_9" CHECK((pid IS NULL AND pid_start IS NULL AND process_group_id IS NULL) OR
        (pid IS NOT NULL AND pid_start IS NOT NULL AND process_group_id IS NOT NULL
          AND typeof(pid)='integer' AND pid>=1 AND typeof(process_group_id)='integer' AND process_group_id>=1)),
	CONSTRAINT "local_execution_cancel_check" CHECK(cancel_state IS NULL OR cancel_state IN ('requested','delivered','exited_observed','already_exited','failed','unknown'))
);;
--> statement-breakpoint
INSERT INTO `__new_project_environment`("project_id", "environment_id", "kind", "created_by", "description", "revision", "config", "attached_at", "updated_at") SELECT "project_id", "environment_id", "kind", "created_by", "description", "revision", "config", "attached_at", "updated_at" FROM `project_environment`;
--> statement-breakpoint
INSERT INTO `__new_environment`("project_id", "id", "kind", "host_id", "host_scope", "created_at") SELECT pe."project_id", e."id", e."kind", e."host_id", e."host_scope", e."created_at" FROM `environment` e JOIN `project_environment` pe ON pe."environment_id" = e."id";
--> statement-breakpoint
INSERT INTO `__new_environment_boundary`("project_id", "environment_id", "host_id", "boundary_key", "claimed_at") SELECT pe."project_id", b."environment_id", b."host_id", b."boundary_key", b."claimed_at" FROM `environment_boundary` b JOIN `project_environment` pe ON pe."environment_id" = b."environment_id";
--> statement-breakpoint
INSERT INTO `__new_environment_resource`("project_id", "environment_id", "incarnation", "state", "provider_ref", "settings_snapshot", "profile_revision", "created_at", "changed_at") SELECT pe."project_id", r."environment_id", r."incarnation", r."state", r."provider_ref", r."settings_snapshot", r."profile_revision", r."created_at", r."changed_at" FROM `environment_resource` r JOIN `project_environment` pe ON pe."environment_id" = r."environment_id";
--> statement-breakpoint
INSERT INTO `__new_local_execution`("id", "project_id", "environment_id", "incarnation", "authorization_generation", "holder_instance_id", "run_id", "chat_id", "request_id", "payload_hash", "operation_json", "state", "result_json", "failure_reason", "created_at", "dispatch_deadline_at", "terminal_at", "pid", "pid_start", "process_group_id", "cancel_id", "cancel_state", "cancel_signal_outcome", "cancel_failure_reason", "cancel_requested_at", "cancel_delivered_at", "cancel_exited_at") SELECT "id", "project_id", "environment_id", "incarnation", "authorization_generation", "holder_instance_id", "run_id", "chat_id", "request_id", "payload_hash", "operation_json", "state", "result_json", "failure_reason", "created_at", "dispatch_deadline_at", "terminal_at", "pid", "pid_start", "process_group_id", "cancel_id", "cancel_state", "cancel_signal_outcome", "cancel_failure_reason", "cancel_requested_at", "cancel_delivered_at", "cancel_exited_at" FROM `local_execution`;
--> statement-breakpoint
DROP TABLE `local_execution`;
--> statement-breakpoint
DROP TABLE `environment_boundary`;
--> statement-breakpoint
DROP TABLE `environment_resource`;
--> statement-breakpoint
DROP TABLE `project_environment`;
--> statement-breakpoint
DROP TABLE `environment`;
--> statement-breakpoint
ALTER TABLE `__new_environment` RENAME TO `environment`;
--> statement-breakpoint
ALTER TABLE `__new_project_environment` RENAME TO `project_environment`;
--> statement-breakpoint
ALTER TABLE `__new_environment_boundary` RENAME TO `environment_boundary`;
--> statement-breakpoint
ALTER TABLE `__new_environment_resource` RENAME TO `environment_resource`;
--> statement-breakpoint
ALTER TABLE `__new_local_execution` RENAME TO `local_execution`;
--> statement-breakpoint
CREATE UNIQUE INDEX `environment_project_id_kind_unique` ON `environment` (`project_id`,`id`,`kind`);
--> statement-breakpoint
CREATE UNIQUE INDEX `environment_project_id_host_unique` ON `environment` (`project_id`,`id`,`host_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `environment_boundary_host_key_unique` ON `environment_boundary` (`host_id`,`boundary_key`);
--> statement-breakpoint
CREATE UNIQUE INDEX `environment_resource_live_unique` ON `environment_resource` (`project_id`,`environment_id`) WHERE "environment_resource"."state" IN ('creating', 'ready', 'retained');
--> statement-breakpoint
CREATE UNIQUE INDEX `local_execution_request_unique` ON `local_execution` (`holder_instance_id`,`request_id`);
--> statement-breakpoint
CREATE INDEX `local_execution_scope_idx` ON `local_execution` (`project_id`,`environment_id`,`created_at`,`id`);
--> statement-breakpoint
PRAGMA foreign_keys=ON;
--> statement-breakpoint
PRAGMA foreign_key_check;
