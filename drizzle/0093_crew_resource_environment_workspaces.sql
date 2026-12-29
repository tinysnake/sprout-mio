PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_crew_resource_request` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`crew_chat_id` text NOT NULL,
	`crew_epoch` integer NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`subject_kind` text NOT NULL,
	`delegation_id` text,
	`attempt` integer,
	`run_id` text NOT NULL,
	`instance_id` text NOT NULL,
	`chat_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`incarnation` integer,
	`operations_json` text NOT NULL,
	`client_request_id` text NOT NULL,
	`payload_hash` text NOT NULL,
	`approval` text NOT NULL,
	`approved_by_profile_id` text,
	`approved_by_instance_id` text,
	`state` text NOT NULL,
	`mutation_id` text,
	`grant_id` text,
	`generation` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`released_at` integer,
	`reason` text,
	FOREIGN KEY (`delegation_id`) REFERENCES `delegation`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`approved_by_profile_id`) REFERENCES `agent_profile`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`approved_by_instance_id`) REFERENCES `agent_instance`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`mutation_id`) REFERENCES `lease_mutation`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`grant_id`) REFERENCES `lease_grant`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`crew_chat_id`,`project_id`) REFERENCES `chat`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`chat_id`,`project_id`) REFERENCES `chat`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`,`instance_id`,`project_id`,`chat_id`) REFERENCES `agent_run`(`id`,`instance_id`,`project_id`,`chat_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`,`environment_id`) REFERENCES `project_environment`(`project_id`,`environment_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "crew_resource_subject_check" CHECK((subject_kind='delegation' AND delegation_id IS NOT NULL AND attempt IS NOT NULL AND attempt>=1) OR (subject_kind='lead_run' AND delegation_id IS NULL AND attempt IS NULL)),
	CONSTRAINT "crew_resource_state_check" CHECK(state IN ('queued','allocated','active','releasing','released','held','attention') AND approval IN ('pending','approved','revoked') AND crew_epoch>=0 AND revision>=0),
	CONSTRAINT "crew_resource_incarnation_check" CHECK(incarnation IS NULL OR (typeof(incarnation)='integer' AND incarnation>=1)),
	CONSTRAINT "crew_resource_active_check" CHECK(state!='active' OR (grant_id IS NOT NULL AND generation IS NOT NULL AND incarnation IS NOT NULL AND approval='approved')),
	CONSTRAINT "crew_resource_occupied_incarnation_check" CHECK(state NOT IN ('allocated','active','releasing','held') OR incarnation IS NOT NULL),
	CONSTRAINT "crew_resource_released_check" CHECK(state!='released' OR released_at IS NOT NULL)
);
--> statement-breakpoint
INSERT INTO `__new_crew_resource_request`("id", "project_id", "crew_chat_id", "crew_epoch", "revision", "subject_kind", "delegation_id", "attempt", "run_id", "instance_id", "chat_id", "environment_id", "incarnation", "operations_json", "client_request_id", "payload_hash", "approval", "approved_by_profile_id", "approved_by_instance_id", "state", "mutation_id", "grant_id", "generation", "created_at", "updated_at", "released_at", "reason")
SELECT c."id", c."project_id", c."crew_chat_id", c."crew_epoch", c."revision", c."subject_kind", c."delegation_id", c."attempt", c."run_id", c."instance_id", c."chat_id",
  COALESCE(
    (SELECT pe."environment_id" FROM `project_environment` pe
      WHERE pe."project_id" = c."project_id" AND pe."kind" = 'remote_machine'
        AND pe."environment_id" = 'env_' || substr(c."machine_id", 5, 8) || substr(c."project_id", 5, 8) LIMIT 1),
    (SELECT pe."environment_id" FROM `project_environment` pe
      JOIN `environment` e ON e."project_id" = pe."project_id" AND e."id" = pe."environment_id"
      WHERE pe."project_id" = c."project_id" AND pe."kind" = 'remote_machine'
        AND e."host_id" = 'eh_' || substr(c."machine_id", 5) LIMIT 1),
    'env_' || substr(c."machine_id", 5, 8) || substr(c."project_id", 5, 8)
  ),
  COALESCE(
    (SELECT l."incarnation" FROM `environment_lease` l
      WHERE l."project_id" = c."project_id"
        AND l."environment_id" = (
          SELECT pe."environment_id" FROM `project_environment` pe
          WHERE pe."project_id" = c."project_id" AND pe."kind" = 'remote_machine'
            AND pe."environment_id" = 'env_' || substr(c."machine_id", 5, 8) || substr(c."project_id", 5, 8) LIMIT 1
        ) LIMIT 1),
    (SELECT max(r."incarnation") FROM `environment_resource` r
      WHERE r."project_id" = c."project_id"
        AND r."environment_id" = (
          SELECT pe."environment_id" FROM `project_environment` pe
          WHERE pe."project_id" = c."project_id" AND pe."kind" = 'remote_machine'
            AND pe."environment_id" = 'env_' || substr(c."machine_id", 5, 8) || substr(c."project_id", 5, 8) LIMIT 1
        )),
    1
  ),
  c."operations_json", c."client_request_id", c."payload_hash", c."approval", c."approved_by_profile_id", c."approved_by_instance_id", c."state", c."mutation_id", c."grant_id", c."generation", c."created_at", c."updated_at", c."released_at", c."reason"
FROM `crew_resource_request` c;--> statement-breakpoint
DROP TABLE `crew_resource_request`;--> statement-breakpoint
ALTER TABLE `__new_crew_resource_request` RENAME TO `crew_resource_request`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `crew_resource_client_unique` ON `crew_resource_request` (`crew_chat_id`,`client_request_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `crew_resource_subject_environment_unique` ON `crew_resource_request` (`run_id`,`environment_id`) WHERE state != 'released';--> statement-breakpoint
CREATE UNIQUE INDEX `crew_resource_environment_slot` ON `crew_resource_request` (`project_id`,`environment_id`) WHERE state IN ('allocated','active','releasing','held');