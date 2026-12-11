
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TEMP TABLE `__env_machine_map` AS
SELECT pm.`project_id` AS `project_id`, pm.`machine_id` AS `machine_id`, pe.`environment_id` AS `environment_id`
FROM `project_machine` pm
JOIN `project_environment` pe ON pe.`project_id` = pm.`project_id`
JOIN `environment` e ON e.`id` = pe.`environment_id` AND e.`host_id` = 'eh_' || substr(pm.`machine_id`, 5);
--> statement-breakpoint
CREATE UNIQUE INDEX `__env_machine_map_unique` ON `__env_machine_map` (`project_id`, `machine_id`);
--> statement-breakpoint
CREATE TEMP TABLE `__migration_rekey_guard` (`ok` integer NOT NULL CHECK (`ok` = 1));
--> statement-breakpoint
INSERT INTO `__migration_rekey_guard` (`ok`)
SELECT CASE WHEN (
  SELECT COUNT(*) FROM (
    SELECT `project_id`, `machine_id` FROM `machine_lease`
    UNION SELECT `project_id`, `machine_id` FROM `lease_authorization`
    UNION SELECT `project_id`, `machine_id` FROM `lease_mutation`
    UNION SELECT `project_id`, `machine_id` FROM `lease_grant`
    UNION SELECT `project_id`, `machine_id` FROM `lease_escrow`
    UNION SELECT `project_id`, `machine_id` FROM `remote_execution`
    UNION SELECT `project_id`, `machine_id` FROM `execution_log_frame`
    UNION SELECT `project_id`, `machine_id` FROM `execution_result`
    UNION SELECT `project_id`, `machine_id` FROM `execution_cancellation`
    UNION SELECT `project_id`, `machine_id` FROM `mcp_session`
  ) old_rows
  LEFT JOIN `__env_machine_map` map
    ON map.`project_id` = old_rows.`project_id` AND map.`machine_id` = old_rows.`machine_id`
  WHERE map.`environment_id` IS NULL
) = 0 THEN 1 ELSE 0 END;
--> statement-breakpoint
CREATE TABLE `__new_environment_lease` (
	`project_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`incarnation` integer DEFAULT 1 NOT NULL,
	`generation` integer NOT NULL,
	`state` text NOT NULL,
	`holder_instance_id` text,
	`owner_kind` text,
	`holder_crew_chat_id` text,
	`changed_at` integer NOT NULL,
	PRIMARY KEY(`project_id`, `environment_id`),
	FOREIGN KEY (`project_id`,`environment_id`) REFERENCES `project_environment`(`project_id`,`environment_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`holder_instance_id`,`project_id`) REFERENCES `agent_instance`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`holder_crew_chat_id`,`project_id`) REFERENCES `chat`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "environment_lease_check_1" CHECK(typeof(generation)='integer' AND generation BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "environment_lease_check_2" CHECK(state IN ('free','held','fencing')),
	CONSTRAINT "environment_lease_check_3" CHECK(typeof(changed_at)='integer' AND changed_at>=0),
	CONSTRAINT "environment_lease_incarnation_check" CHECK(typeof(incarnation)='integer' AND incarnation >= 1),
	CONSTRAINT "environment_lease_check_7" CHECK((state='free' AND holder_instance_id IS NULL AND owner_kind IS NULL AND holder_crew_chat_id IS NULL) OR
        (state IN ('held','fencing') AND owner_kind IS NOT NULL AND ((owner_kind='instance' AND holder_instance_id IS NOT NULL AND holder_crew_chat_id IS NULL) OR (owner_kind='crew' AND holder_instance_id IS NULL AND holder_crew_chat_id IS NOT NULL)))),
	CONSTRAINT "environment_lease_check_8" CHECK(state='free' OR generation>0)
);
--> statement-breakpoint
INSERT INTO `__new_environment_lease`("project_id", "environment_id", "incarnation", "generation", "state", "holder_instance_id", "owner_kind", "holder_crew_chat_id", "changed_at") SELECT src.`project_id`, map.`environment_id`, 1, src.`generation`, src.`state`, src.`holder_instance_id`, src.`owner_kind`, src.`holder_crew_chat_id`, src.`changed_at` FROM `machine_lease` src JOIN `__env_machine_map` map ON map.`project_id`=src.`project_id` AND map.`machine_id`=src.`machine_id`;--> statement-breakpoint
DROP TABLE `machine_lease`;--> statement-breakpoint
ALTER TABLE `__new_environment_lease` RENAME TO `environment_lease`;--> statement-breakpoint
CREATE TRIGGER `environment_lease_generation_monotone` BEFORE UPDATE OF generation ON `environment_lease`
WHEN NEW.generation<OLD.generation OR NEW.generation>OLD.generation+1
  BEGIN SELECT RAISE(ABORT,'lease generation must advance by one'); END;--> statement-breakpoint
CREATE TABLE `__new_execution_log_frame` (
	`execution_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`project_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`authorization_generation` integer NOT NULL,
	`holder_instance_id` text NOT NULL,
	`stream` text NOT NULL,
	`byte_start` integer NOT NULL,
	`byte_end` integer NOT NULL,
	`payload_bytes` blob,
	`checksum` text NOT NULL,
	`gap_from_seq` integer,
	`gap_to_seq` integer,
	`durable_at` integer NOT NULL,
	PRIMARY KEY(`execution_id`, `sequence`),
	FOREIGN KEY (`execution_id`,`project_id`,`environment_id`,`authorization_generation`,`holder_instance_id`) REFERENCES `remote_execution`(`id`,`project_id`,`environment_id`,`authorization_generation`,`holder_instance_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "execution_log_frame_check_1" CHECK(typeof(sequence)='integer' AND sequence BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "execution_log_frame_check_2" CHECK(stream IN ('stdout','stderr')),
	CONSTRAINT "execution_log_frame_check_3" CHECK(typeof(byte_start)='integer' AND byte_start>=0 AND typeof(byte_end)='integer' AND byte_end>=byte_start),
	CONSTRAINT "execution_log_frame_check_4" CHECK(payload_bytes IS NULL OR length(payload_bytes)<=16384),
	CONSTRAINT "execution_log_frame_check_5" CHECK(length(checksum)=64 AND checksum NOT GLOB '*[^0-9a-f]*'),
	CONSTRAINT "execution_log_frame_check_6" CHECK(typeof(durable_at)='integer' AND durable_at>=0),
	CONSTRAINT "execution_log_frame_check_7" CHECK((payload_bytes IS NOT NULL AND gap_from_seq IS NULL AND gap_to_seq IS NULL) OR
        (payload_bytes IS NULL AND gap_from_seq IS NOT NULL AND gap_to_seq IS NOT NULL
          AND typeof(gap_from_seq)='integer' AND typeof(gap_to_seq)='integer'
          AND gap_from_seq>=1 AND gap_to_seq>=gap_from_seq))
);
--> statement-breakpoint
INSERT INTO `__new_execution_log_frame`("execution_id", "sequence", "project_id", "environment_id", "authorization_generation", "holder_instance_id", "stream", "byte_start", "byte_end", "payload_bytes", "checksum", "gap_from_seq", "gap_to_seq", "durable_at") SELECT src.`execution_id`, src.`sequence`, src.`project_id`, map.`environment_id`, src.`authorization_generation`, src.`holder_instance_id`, src.`stream`, src.`byte_start`, src.`byte_end`, src.`payload_bytes`, src.`checksum`, src.`gap_from_seq`, src.`gap_to_seq`, src.`durable_at` FROM `execution_log_frame` src JOIN `__env_machine_map` map ON map.`project_id`=src.`project_id` AND map.`machine_id`=src.`machine_id`;--> statement-breakpoint
DROP TABLE `execution_log_frame`;--> statement-breakpoint
ALTER TABLE `__new_execution_log_frame` RENAME TO `execution_log_frame`;--> statement-breakpoint
CREATE TABLE `__new_execution_result` (
	`execution_id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`authorization_generation` integer NOT NULL,
	`holder_instance_id` text NOT NULL,
	`payload_hash` text NOT NULL,
	`outcome` text NOT NULL,
	`payload_json` text NOT NULL,
	`recorded_at` integer NOT NULL,
	FOREIGN KEY (`execution_id`,`project_id`,`environment_id`,`authorization_generation`,`holder_instance_id`) REFERENCES `remote_execution`(`id`,`project_id`,`environment_id`,`authorization_generation`,`holder_instance_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "execution_result_check_1" CHECK(length(payload_hash)=64 AND payload_hash NOT GLOB '*[^0-9a-f]*'),
	CONSTRAINT "execution_result_check_2" CHECK(outcome IN ('succeeded','failed','rejected','timed_out','unknown')),
	CONSTRAINT "execution_result_check_3" CHECK(CASE WHEN json_valid(payload_json) THEN json_type(payload_json)='object' ELSE 0 END),
	CONSTRAINT "execution_result_check_4" CHECK(typeof(recorded_at)='integer' AND recorded_at>=0)
);
--> statement-breakpoint
INSERT INTO `__new_execution_result`("execution_id", "project_id", "environment_id", "authorization_generation", "holder_instance_id", "payload_hash", "outcome", "payload_json", "recorded_at") SELECT src.`execution_id`, src.`project_id`, map.`environment_id`, src.`authorization_generation`, src.`holder_instance_id`, src.`payload_hash`, src.`outcome`, src.`payload_json`, src.`recorded_at` FROM `execution_result` src JOIN `__env_machine_map` map ON map.`project_id`=src.`project_id` AND map.`machine_id`=src.`machine_id`;--> statement-breakpoint
DROP TABLE `execution_result`;--> statement-breakpoint
ALTER TABLE `__new_execution_result` RENAME TO `execution_result`;--> statement-breakpoint
CREATE TABLE `__new_lease_authorization` (
	`project_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`generation` integer NOT NULL,
	`holder_instance_id` text,
	`owner_kind` text,
	`owner_crew_chat_id` text,
	`state` text NOT NULL,
	`issued_at` integer NOT NULL,
	`revoked_at` integer,
	`reason` text NOT NULL,
	PRIMARY KEY(`project_id`, `environment_id`, `generation`),
	FOREIGN KEY (`project_id`,`environment_id`) REFERENCES `environment_lease`(`project_id`,`environment_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`holder_instance_id`,`project_id`) REFERENCES `agent_instance`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`owner_crew_chat_id`,`project_id`) REFERENCES `chat`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "lease_authorization_check_1" CHECK(typeof(generation)='integer' AND generation BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "lease_authorization_check_2" CHECK(state IN ('free','active','draining','escrowed','revoked')),
	CONSTRAINT "lease_authorization_check_3" CHECK(typeof(issued_at)='integer' AND issued_at>=0),
	CONSTRAINT "lease_authorization_check_4" CHECK(reason IN ('initial','acquire','release','handoff','reclaim','escrow','claim','escrow_cancel','grant','revoke_grant')),
	CONSTRAINT "lease_authorization_check_9" CHECK((state='free' AND holder_instance_id IS NULL AND revoked_at IS NULL) OR
        (state IN ('active','draining','escrowed') AND holder_instance_id IS NOT NULL AND revoked_at IS NULL) OR
        (state='revoked' AND revoked_at IS NOT NULL AND typeof(revoked_at)='integer' AND revoked_at>=issued_at)),
	CONSTRAINT "lease_authorization_check_10" CHECK(generation>0 OR holder_instance_id IS NULL),
	CONSTRAINT "lease_authorization_owner_check" CHECK((owner_kind IS NULL AND owner_crew_chat_id IS NULL AND holder_instance_id IS NULL) OR (owner_kind IS NOT NULL AND owner_kind='instance' AND owner_crew_chat_id IS NULL AND holder_instance_id IS NOT NULL) OR (owner_kind IS NOT NULL AND owner_kind='crew' AND owner_crew_chat_id IS NOT NULL AND holder_instance_id IS NOT NULL))
);
--> statement-breakpoint
INSERT INTO `__new_lease_authorization`("project_id", "environment_id", "generation", "holder_instance_id", "owner_kind", "owner_crew_chat_id", "state", "issued_at", "revoked_at", "reason") SELECT src.`project_id`, map.`environment_id`, src.`generation`, src.`holder_instance_id`, src.`owner_kind`, src.`owner_crew_chat_id`, src.`state`, src.`issued_at`, src.`revoked_at`, src.`reason` FROM `lease_authorization` src JOIN `__env_machine_map` map ON map.`project_id`=src.`project_id` AND map.`machine_id`=src.`machine_id`;--> statement-breakpoint
DROP TABLE `lease_authorization`;--> statement-breakpoint
ALTER TABLE `__new_lease_authorization` RENAME TO `lease_authorization`;--> statement-breakpoint
CREATE UNIQUE INDEX `lease_authorization_project_id_environment_id_generation_holder_instance_id_unique` ON `lease_authorization` (`project_id`,`environment_id`,`generation`,`holder_instance_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `lease_one_live_authorization` ON `lease_authorization` (`project_id`,`environment_id`) WHERE state IN ('free','active','draining','escrowed');--> statement-breakpoint
CREATE TABLE `__new_lease_mutation` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`actor_kind` text NOT NULL,
	`actor_id` text NOT NULL,
	`request_id` text NOT NULL,
	`payload_hash` text NOT NULL,
	`action` text NOT NULL,
	`expected_generation` integer NOT NULL,
	`target_instance_id` text,
	`resource_request_id` text,
	`target_run_id` text,
	`target_attempt` integer,
	`crew_epoch` integer,
	`state` text NOT NULL,
	`completed_generation` integer,
	`created_at` integer NOT NULL,
	`completed_at` integer,
	FOREIGN KEY (`resource_request_id`) REFERENCES `crew_resource_request`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`target_run_id`) REFERENCES `agent_run`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`,`environment_id`) REFERENCES `environment_lease`(`project_id`,`environment_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`,`environment_id`,`expected_generation`) REFERENCES `lease_authorization`(`project_id`,`environment_id`,`generation`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`target_instance_id`,`project_id`) REFERENCES `agent_instance`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`,`environment_id`,`completed_generation`) REFERENCES `lease_authorization`(`project_id`,`environment_id`,`generation`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "lease_mutation_check_1" CHECK(actor_kind IN ('agent','human')),
	CONSTRAINT "lease_mutation_check_2" CHECK(length(payload_hash)=64 AND payload_hash NOT GLOB '*[^0-9a-f]*'),
	CONSTRAINT "lease_mutation_check_3" CHECK(action IN ('acquire','release','handoff','reclaim','grant','revoke_grant')),
	CONSTRAINT "lease_mutation_check_4" CHECK(typeof(expected_generation)='integer' AND expected_generation BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "lease_mutation_check_5" CHECK(state IN ('pending','completed')),
	CONSTRAINT "lease_mutation_check_6" CHECK(typeof(created_at)='integer' AND created_at>=0),
	CONSTRAINT "lease_mutation_check_12" CHECK((action IN ('handoff','grant') AND target_instance_id IS NOT NULL) OR (action NOT IN ('handoff','grant') AND target_instance_id IS NULL)),
	CONSTRAINT "lease_mutation_check_13" CHECK((actor_kind='agent' AND action IN ('acquire','release','handoff','grant','revoke_grant')) OR (actor_kind='human' AND action='reclaim')),
	CONSTRAINT "lease_mutation_check_14" CHECK((state='pending' AND action!='acquire' AND completed_at IS NULL AND completed_generation IS NULL) OR
        (state='completed' AND completed_at IS NOT NULL AND typeof(completed_at)='integer' AND completed_at>=created_at
          AND completed_generation IS NOT NULL AND typeof(completed_generation)='integer'
          AND completed_generation BETWEEN expected_generation AND 9007199254740991)),
	CONSTRAINT "lease_mutation_check_15" CHECK(state='pending' OR completed_generation=expected_generation+1 OR
        (action='acquire' AND completed_generation=expected_generation))
);
--> statement-breakpoint
INSERT INTO `__new_lease_mutation`("id", "project_id", "environment_id", "actor_kind", "actor_id", "request_id", "payload_hash", "action", "expected_generation", "target_instance_id", "resource_request_id", "target_run_id", "target_attempt", "crew_epoch", "state", "completed_generation", "created_at", "completed_at") SELECT src.`id`, src.`project_id`, map.`environment_id`, src.`actor_kind`, src.`actor_id`, src.`request_id`, src.`payload_hash`, src.`action`, src.`expected_generation`, src.`target_instance_id`, src.`resource_request_id`, src.`target_run_id`, src.`target_attempt`, src.`crew_epoch`, src.`state`, src.`completed_generation`, src.`created_at`, src.`completed_at` FROM `lease_mutation` src JOIN `__env_machine_map` map ON map.`project_id`=src.`project_id` AND map.`machine_id`=src.`machine_id`;--> statement-breakpoint
DROP TABLE `lease_mutation`;--> statement-breakpoint
ALTER TABLE `__new_lease_mutation` RENAME TO `lease_mutation`;--> statement-breakpoint
CREATE UNIQUE INDEX `lease_mutation_actor_kind_actor_id_request_id_unique` ON `lease_mutation` (`actor_kind`,`actor_id`,`request_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `lease_one_pending_mutation` ON `lease_mutation` (`project_id`,`environment_id`) WHERE state='pending';--> statement-breakpoint
CREATE TABLE `__new_execution_cancellation` (
	`id` text PRIMARY KEY NOT NULL,
	`execution_id` text NOT NULL,
	`request_id` text NOT NULL,
	`project_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`machine_id` text NOT NULL,
	`authorization_generation` integer NOT NULL,
	`holder_instance_id` text NOT NULL,
	`actor_kind` text NOT NULL,
	`actor_id` text NOT NULL,
	`state` text NOT NULL,
	`signal_outcome` text DEFAULT 'none' NOT NULL,
	`policy` text DEFAULT 'term_then_kill' NOT NULL,
	`term_wait_ms` integer DEFAULT 2000 NOT NULL,
	`requested_at` integer NOT NULL,
	`delivered_at` integer,
	`exited_at` integer,
	`failure_reason` text,
	FOREIGN KEY (`execution_id`) REFERENCES `remote_execution`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`,`environment_id`,`authorization_generation`,`holder_instance_id`) REFERENCES `lease_authorization`(`project_id`,`environment_id`,`generation`,`holder_instance_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "execution_cancellation_check_1" CHECK(state IN ('requested','delivered','exited_observed','already_exited','failed','unknown')),
	CONSTRAINT "execution_cancellation_check_2" CHECK(signal_outcome IN ('none','term_delivered','kill_delivered')),
	CONSTRAINT "execution_cancellation_check_3" CHECK(typeof(requested_at)='integer' AND requested_at>=0),
	CONSTRAINT "execution_cancellation_check_4" CHECK(delivered_at IS NULL OR (typeof(delivered_at)='integer' AND delivered_at>=requested_at)),
	CONSTRAINT "execution_cancellation_check_5" CHECK(exited_at IS NULL OR (typeof(exited_at)='integer' AND delivered_at IS NOT NULL AND exited_at>=delivered_at)),
	CONSTRAINT "execution_cancellation_check_6" CHECK(failure_reason IS NULL OR failure_reason IN ('signal_failed','delivery_unconfirmed','exit_not_observed')),
	CONSTRAINT "execution_cancellation_check_7" CHECK((state='requested' AND delivered_at IS NULL AND exited_at IS NULL AND failure_reason IS NULL AND signal_outcome='none') OR
        (state='delivered' AND delivered_at IS NOT NULL AND exited_at IS NULL AND failure_reason IS NULL) OR
        (state IN ('exited_observed','already_exited') AND delivered_at IS NOT NULL AND exited_at IS NOT NULL AND failure_reason IS NULL) OR
        (state='failed' AND delivered_at IS NOT NULL AND exited_at IS NULL AND failure_reason IS NOT NULL) OR
        (state='unknown' AND exited_at IS NULL AND failure_reason IS NOT NULL)),
	CONSTRAINT "execution_cancellation_check_8" CHECK(length(request_id)>7 AND substr(request_id,1,7)='cancel:'),
	CONSTRAINT "execution_cancellation_check_9" CHECK(policy IN ('term_then_kill','kill')),
	CONSTRAINT "execution_cancellation_check_10" CHECK(term_wait_ms BETWEEN 1 AND 10000),
	CONSTRAINT "execution_cancellation_check_11" CHECK(actor_kind IN ('agent','human')),
	CONSTRAINT "execution_cancellation_check_12" CHECK(length(actor_id)>0)
);
--> statement-breakpoint
INSERT INTO `__new_execution_cancellation`("id", "execution_id", "request_id", "project_id", "environment_id", "machine_id", "authorization_generation", "holder_instance_id", "actor_kind", "actor_id", "state", "signal_outcome", "policy", "term_wait_ms", "requested_at", "delivered_at", "exited_at", "failure_reason") SELECT src.`id`, src.`execution_id`, src.`request_id`, src.`project_id`, map.`environment_id`, src.`machine_id`, src.`authorization_generation`, src.`holder_instance_id`, src.`actor_kind`, src.`actor_id`, src.`state`, src.`signal_outcome`, src.`policy`, src.`term_wait_ms`, src.`requested_at`, src.`delivered_at`, src.`exited_at`, src.`failure_reason` FROM `execution_cancellation` src JOIN `__env_machine_map` map ON map.`project_id`=src.`project_id` AND map.`machine_id`=src.`machine_id`;--> statement-breakpoint
DROP TABLE `execution_cancellation`;--> statement-breakpoint
ALTER TABLE `__new_execution_cancellation` RENAME TO `execution_cancellation`;--> statement-breakpoint
CREATE UNIQUE INDEX `execution_cancellation_holder_instance_id_request_id_unique` ON `execution_cancellation` (`holder_instance_id`,`request_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `execution_cancellation_id_project_id_environment_id_authorization_generation_holder_instance_id_unique` ON `execution_cancellation` (`id`,`project_id`,`environment_id`,`authorization_generation`,`holder_instance_id`);--> statement-breakpoint
CREATE TABLE `__new_lease_escrow` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`state` text NOT NULL,
	`chat_id` text NOT NULL,
	`target_agent_profile_id` text,
	`escrowed_by_instance_id` text NOT NULL,
	`escrowed_at` integer NOT NULL,
	`escrow_request_id` text NOT NULL,
	`escrow_payload_hash` text NOT NULL,
	`escrow_generation` integer NOT NULL,
	`claimed_by_instance_id` text,
	`claimed_at` integer,
	`claimed_generation` integer,
	`claim_request_id` text,
	`claim_payload_hash` text,
	`closed_at` integer,
	`timeout_notified_at` integer,
	`timeout_notice_attempt` integer,
	`timeout_notice_next_at` integer,
	`timeout_escalated_at` integer,
	FOREIGN KEY (`project_id`,`environment_id`) REFERENCES `environment_lease`(`project_id`,`environment_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`chat_id`,`project_id`) REFERENCES `chat`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`target_agent_profile_id`) REFERENCES `agent_profile`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`escrowed_by_instance_id`,`project_id`) REFERENCES `agent_instance`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`claimed_by_instance_id`,`project_id`) REFERENCES `agent_instance`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "lease_escrow_check_1" CHECK(state IN ('escrowed','claimed','cancelled','superseded')),
	CONSTRAINT "lease_escrow_check_2" CHECK(typeof(escrowed_at)='integer' AND escrowed_at>=0),
	CONSTRAINT "lease_escrow_check_3" CHECK(typeof(escrow_generation)='integer' AND escrow_generation BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "lease_escrow_check_4" CHECK(length(escrow_payload_hash)=64 AND escrow_payload_hash NOT GLOB '*[^0-9a-f]*'),
	CONSTRAINT "lease_escrow_check_5" CHECK((state='escrowed' AND claimed_by_instance_id IS NULL AND claimed_at IS NULL AND claimed_generation IS NULL AND claim_request_id IS NULL AND claim_payload_hash IS NULL AND closed_at IS NULL) OR
        (state<>'escrowed' AND closed_at IS NOT NULL AND typeof(closed_at)='integer' AND closed_at>=escrowed_at)),
	CONSTRAINT "lease_escrow_check_6" CHECK((state='claimed' AND claimed_by_instance_id IS NOT NULL AND typeof(claimed_generation)='integer' AND claimed_generation>escrow_generation) OR
        (state<>'claimed' AND claimed_by_instance_id IS NULL AND claimed_generation IS NULL)),
	CONSTRAINT "lease_escrow_check_7" CHECK((claimed_at IS NULL AND claim_request_id IS NULL AND claim_payload_hash IS NULL) OR
        (claimed_at IS NOT NULL AND typeof(claimed_at)='integer' AND claimed_at>=escrowed_at AND claim_request_id IS NOT NULL AND length(claim_payload_hash)=64 AND claim_payload_hash NOT GLOB '*[^0-9a-f]*')),
	CONSTRAINT "lease_escrow_check_8" CHECK((timeout_notified_at IS NULL OR (typeof(timeout_notified_at)='integer' AND timeout_notified_at>=escrowed_at)) AND
        (timeout_escalated_at IS NULL OR (typeof(timeout_escalated_at)='integer' AND timeout_escalated_at>=escrowed_at AND timeout_notified_at IS NOT NULL)) AND
        ((timeout_notice_attempt IS NULL AND timeout_notice_next_at IS NULL) OR
          (timeout_notice_attempt IS NOT NULL AND typeof(timeout_notice_attempt)='integer' AND timeout_notice_attempt>=1 AND
           timeout_notice_next_at IS NOT NULL AND typeof(timeout_notice_next_at)='integer' AND timeout_notice_next_at>=escrowed_at)) AND
        (timeout_notice_attempt IS NULL OR timeout_notified_at IS NOT NULL))
);
--> statement-breakpoint
INSERT INTO `__new_lease_escrow`("id", "project_id", "environment_id", "state", "chat_id", "target_agent_profile_id", "escrowed_by_instance_id", "escrowed_at", "escrow_request_id", "escrow_payload_hash", "escrow_generation", "claimed_by_instance_id", "claimed_at", "claimed_generation", "claim_request_id", "claim_payload_hash", "closed_at", "timeout_notified_at", "timeout_notice_attempt", "timeout_notice_next_at", "timeout_escalated_at") SELECT src.`id`, src.`project_id`, map.`environment_id`, src.`state`, src.`chat_id`, src.`target_agent_profile_id`, src.`escrowed_by_instance_id`, src.`escrowed_at`, src.`escrow_request_id`, src.`escrow_payload_hash`, src.`escrow_generation`, src.`claimed_by_instance_id`, src.`claimed_at`, src.`claimed_generation`, src.`claim_request_id`, src.`claim_payload_hash`, src.`closed_at`, src.`timeout_notified_at`, src.`timeout_notice_attempt`, src.`timeout_notice_next_at`, src.`timeout_escalated_at` FROM `lease_escrow` src JOIN `__env_machine_map` map ON map.`project_id`=src.`project_id` AND map.`machine_id`=src.`machine_id`;--> statement-breakpoint
DROP TABLE `lease_escrow`;--> statement-breakpoint
ALTER TABLE `__new_lease_escrow` RENAME TO `lease_escrow`;--> statement-breakpoint
CREATE UNIQUE INDEX `lease_escrow_id_project_unique` ON `lease_escrow` (`id`,`project_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `lease_one_live_escrow` ON `lease_escrow` (`project_id`,`environment_id`) WHERE state='escrowed';--> statement-breakpoint
CREATE UNIQUE INDEX `lease_escrow_escrow_request_unique` ON `lease_escrow` (`escrowed_by_instance_id`,`escrow_request_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `lease_escrow_claim_request_unique` ON `lease_escrow` (`claimed_by_instance_id`,`claim_request_id`);--> statement-breakpoint
CREATE TABLE `__new_lease_grant` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`generation` integer NOT NULL,
	`crew_chat_id` text NOT NULL,
	`crew_epoch` integer NOT NULL,
	`subject_kind` text NOT NULL,
	`delegation_id` text,
	`attempt` integer,
	`expires_at` integer NOT NULL,
	`grantor_instance_id` text NOT NULL,
	`grantee_instance_id` text NOT NULL,
	`grantee_run_id` text NOT NULL,
	`state` text NOT NULL,
	`request_id` text NOT NULL,
	`issued_at` integer NOT NULL,
	`revoked_at` integer,
	FOREIGN KEY (`delegation_id`) REFERENCES `delegation`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`,`environment_id`,`generation`,`grantee_instance_id`) REFERENCES `lease_authorization`(`project_id`,`environment_id`,`generation`,`holder_instance_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`grantee_run_id`,`project_id`) REFERENCES `agent_run`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`crew_chat_id`,`project_id`) REFERENCES `chat`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`grantor_instance_id`,`project_id`) REFERENCES `agent_instance`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`grantee_instance_id`,`project_id`) REFERENCES `agent_instance`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "lease_grant_check_1" CHECK(state IN ('active','revoked')),
	CONSTRAINT "lease_grant_subject_check" CHECK(crew_epoch>=0 AND expires_at>issued_at AND ((subject_kind='delegation' AND delegation_id IS NOT NULL AND attempt IS NOT NULL AND attempt>=1) OR (subject_kind='lead_run' AND delegation_id IS NULL AND attempt IS NULL))),
	CONSTRAINT "lease_grant_check_2" CHECK((state='active' AND revoked_at IS NULL) OR (state='revoked' AND revoked_at IS NOT NULL)),
	CONSTRAINT "lease_grant_check_3" CHECK(typeof(issued_at)='integer' AND issued_at>=0 AND (revoked_at IS NULL OR (typeof(revoked_at)='integer' AND revoked_at>=issued_at)))
);
--> statement-breakpoint
INSERT INTO `__new_lease_grant`("id", "project_id", "environment_id", "generation", "crew_chat_id", "crew_epoch", "subject_kind", "delegation_id", "attempt", "expires_at", "grantor_instance_id", "grantee_instance_id", "grantee_run_id", "state", "request_id", "issued_at", "revoked_at") SELECT src.`id`, src.`project_id`, map.`environment_id`, src.`generation`, src.`crew_chat_id`, src.`crew_epoch`, src.`subject_kind`, src.`delegation_id`, src.`attempt`, src.`expires_at`, src.`grantor_instance_id`, src.`grantee_instance_id`, src.`grantee_run_id`, src.`state`, src.`request_id`, src.`issued_at`, src.`revoked_at` FROM `lease_grant` src JOIN `__env_machine_map` map ON map.`project_id`=src.`project_id` AND map.`machine_id`=src.`machine_id`;--> statement-breakpoint
DROP TABLE `lease_grant`;--> statement-breakpoint
ALTER TABLE `__new_lease_grant` RENAME TO `lease_grant`;--> statement-breakpoint
CREATE TRIGGER `lease_grant_run_instance_guard` BEFORE INSERT ON lease_grant
WHEN NOT EXISTS (
  SELECT 1 FROM agent_run r
  WHERE r.id = NEW.grantee_run_id
    AND r.project_id = NEW.project_id
    AND r.instance_id = NEW.grantee_instance_id
)
BEGIN
  SELECT RAISE(ABORT, 'lease_grant_run_instance_mismatch');
END;--> statement-breakpoint
CREATE TRIGGER `lease_grant_run_instance_guard_update` BEFORE UPDATE OF grantee_run_id, grantee_instance_id, project_id ON lease_grant
WHEN NOT EXISTS (
  SELECT 1 FROM agent_run r
  WHERE r.id = NEW.grantee_run_id
    AND r.project_id = NEW.project_id
    AND r.instance_id = NEW.grantee_instance_id
)
BEGIN
  SELECT RAISE(ABORT, 'lease_grant_run_instance_mismatch');
END;--> statement-breakpoint

CREATE UNIQUE INDEX `lease_grant_generation_grantee_unique` ON `lease_grant` (`project_id`,`environment_id`,`generation`,`grantee_instance_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `lease_grant_grantor_request_unique` ON `lease_grant` (`grantor_instance_id`,`request_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `lease_grant_one_active_per_environment` ON `lease_grant` (`project_id`,`environment_id`) WHERE state = 'active';--> statement-breakpoint
CREATE TABLE `__new_mcp_session` (
	`id` text PRIMARY KEY NOT NULL,
	`process_id` text NOT NULL,
	`project_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`machine_id` text NOT NULL,
	`registration_id` text NOT NULL,
	`registration_revision` integer NOT NULL,
	`transport` text NOT NULL,
	`config_hash` text NOT NULL,
	`worker_incarnation_id` text NOT NULL,
	`run_id` text NOT NULL,
	`holder_instance_id` text NOT NULL,
	`authorization_generation` integer NOT NULL,
	`grant_id` text NOT NULL,
	`chat_id` text NOT NULL,
	`open_request_id` text NOT NULL,
	`open_hash` text NOT NULL,
	`state` text NOT NULL,
	`created_at` integer NOT NULL,
	`attached_at` integer,
	`connected_at` integer,
	`ended_at` integer,
	`end_reason` text,
	`protocol_version` text,
	`client_high_water` integer NOT NULL,
	`worker_ack_client_seq` integer NOT NULL,
	`server_high_water` integer NOT NULL,
	`host_ack_server_seq` integer NOT NULL,
	`worker_state_revision` integer NOT NULL,
	`worker_state_hash` text,
	`worker_detached_at` integer,
	`fence_mutation_id` text,
	`worker_connection_generation` integer NOT NULL,
	`server_boot_id` text NOT NULL,
	`worker_attempt_id` text NOT NULL,
	FOREIGN KEY (`process_id`,`registration_id`,`registration_revision`,`project_id`,`machine_id`,`transport`,`worker_incarnation_id`) REFERENCES `mcp_server_process`(`id`,`registration_id`,`registration_revision`,`project_id`,`machine_id`,`transport`,`worker_incarnation_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`,`environment_id`,`authorization_generation`) REFERENCES `lease_authorization`(`project_id`,`environment_id`,`generation`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`,`holder_instance_id`,`project_id`,`chat_id`) REFERENCES `agent_run`(`id`,`instance_id`,`project_id`,`chat_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`grant_id`,`run_id`,`holder_instance_id`,`project_id`,`chat_id`) REFERENCES `remote_tool_grant`(`id`,`run_id`,`instance_id`,`project_id`,`chat_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`machine_id`,`worker_connection_generation`,`server_boot_id`,`worker_attempt_id`) REFERENCES `machine_connection`(`machine_id`,`generation`,`boot_id`,`attempt_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "mcp_registration_revision_integer" CHECK(typeof(registration_revision)='integer' AND registration_revision BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "mcp_worker_connection_generation_integer" CHECK(typeof(worker_connection_generation)='integer' AND worker_connection_generation BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "mcp_authorization_generation_integer" CHECK(typeof(authorization_generation)='integer' AND authorization_generation BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "mcp_created_at_integer" CHECK(typeof(created_at)='integer' AND created_at BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "mcp_client_high_water_integer" CHECK(typeof(client_high_water)='integer' AND client_high_water BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "mcp_worker_ack_client_seq_integer" CHECK(typeof(worker_ack_client_seq)='integer' AND worker_ack_client_seq BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "mcp_server_high_water_integer" CHECK(typeof(server_high_water)='integer' AND server_high_water BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "mcp_host_ack_server_seq_integer" CHECK(typeof(host_ack_server_seq)='integer' AND host_ack_server_seq BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "mcp_worker_state_revision_integer" CHECK(typeof(worker_state_revision)='integer' AND worker_state_revision BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "mcp_config_hash_hash" CHECK(length(config_hash)=64 AND config_hash NOT GLOB '*[^0-9a-f]*'),
	CONSTRAINT "mcp_open_hash_hash" CHECK(length(open_hash)=64 AND open_hash NOT GLOB '*[^0-9a-f]*'),
	CONSTRAINT "mcp_attached_at_integer" CHECK(attached_at IS NULL OR (typeof(attached_at)='integer' AND attached_at BETWEEN 0 AND 9007199254740991)),
	CONSTRAINT "mcp_connected_at_integer" CHECK(connected_at IS NULL OR (typeof(connected_at)='integer' AND connected_at BETWEEN 0 AND 9007199254740991)),
	CONSTRAINT "mcp_ended_at_integer" CHECK(ended_at IS NULL OR (typeof(ended_at)='integer' AND ended_at BETWEEN 0 AND 9007199254740991)),
	CONSTRAINT "mcp_worker_detached_at_integer" CHECK(worker_detached_at IS NULL OR (typeof(worker_detached_at)='integer' AND worker_detached_at BETWEEN 0 AND 9007199254740991)),
	CONSTRAINT "mcp_session_transport" CHECK(transport IN ('stdio','streamableHttp')),
	CONSTRAINT "mcp_session_state" CHECK(state IN ('connecting','connected','disconnected','failed','closed')),
	CONSTRAINT "mcp_session_cursors" CHECK(worker_ack_client_seq<=client_high_water AND host_ack_server_seq<=server_high_water),
	CONSTRAINT "mcp_session_protocol" CHECK(protocol_version IS NULL OR length(protocol_version) BETWEEN 1 AND 64),
	CONSTRAINT "mcp_session_attached" CHECK(attached_at IS NULL OR attached_at>=created_at),
	CONSTRAINT "mcp_session_connected" CHECK(connected_at IS NULL OR (attached_at IS NOT NULL AND connected_at>=attached_at AND protocol_version IS NOT NULL)),
	CONSTRAINT "mcp_session_connecting" CHECK(state<>'connecting' OR connected_at IS NULL),
	CONSTRAINT "mcp_session_connected_state" CHECK(state<>'connected' OR connected_at IS NOT NULL),
	CONSTRAINT "mcp_session_lifecycle" CHECK((state IN ('connecting','connected') AND ended_at IS NULL AND end_reason IS NULL) OR (state IN ('disconnected','failed','closed') AND ended_at IS NOT NULL AND (connected_at IS NULL OR ended_at>=connected_at) AND end_reason IS NOT NULL)),
	CONSTRAINT "mcp_session_end_reason" CHECK(end_reason IS NULL OR end_reason IN ('client_closed','grant_expired','run_ended','authorization_revoked','target_lost','worker_lost','transport_error','overflow','timeout')),
	CONSTRAINT "mcp_session_worker_state" CHECK((worker_state_revision=0 AND worker_state_hash IS NULL) OR (worker_state_revision>0 AND worker_state_hash IS NOT NULL AND length(worker_state_hash)=64 AND worker_state_hash NOT GLOB '*[^0-9a-f]*'))
);
--> statement-breakpoint
INSERT INTO `__new_mcp_session`("id", "process_id", "project_id", "environment_id", "machine_id", "registration_id", "registration_revision", "transport", "config_hash", "worker_incarnation_id", "run_id", "holder_instance_id", "authorization_generation", "grant_id", "chat_id", "open_request_id", "open_hash", "state", "created_at", "attached_at", "connected_at", "ended_at", "end_reason", "protocol_version", "client_high_water", "worker_ack_client_seq", "server_high_water", "host_ack_server_seq", "worker_state_revision", "worker_state_hash", "worker_detached_at", "fence_mutation_id", "worker_connection_generation", "server_boot_id", "worker_attempt_id") SELECT src.`id`, src.`process_id`, src.`project_id`, map.`environment_id`, src.`machine_id`, src.`registration_id`, src.`registration_revision`, src.`transport`, src.`config_hash`, src.`worker_incarnation_id`, src.`run_id`, src.`holder_instance_id`, src.`authorization_generation`, src.`grant_id`, src.`chat_id`, src.`open_request_id`, src.`open_hash`, src.`state`, src.`created_at`, src.`attached_at`, src.`connected_at`, src.`ended_at`, src.`end_reason`, src.`protocol_version`, src.`client_high_water`, src.`worker_ack_client_seq`, src.`server_high_water`, src.`host_ack_server_seq`, src.`worker_state_revision`, src.`worker_state_hash`, src.`worker_detached_at`, src.`fence_mutation_id`, src.`worker_connection_generation`, src.`server_boot_id`, src.`worker_attempt_id` FROM `mcp_session` src JOIN `__env_machine_map` map ON map.`project_id`=src.`project_id` AND map.`machine_id`=src.`machine_id`;--> statement-breakpoint
DROP TABLE `mcp_session`;--> statement-breakpoint
ALTER TABLE `__new_mcp_session` RENAME TO `mcp_session`;--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_session_open_unique` ON `mcp_session` (`grant_id`,`open_request_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_session_process_unique` ON `mcp_session` (`process_id`) WHERE "mcp_session"."state" IN ('connecting','connected');--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_session_frame_identity_unique` ON `mcp_session` (`id`,`project_id`,`machine_id`,`authorization_generation`,`holder_instance_id`,`process_id`);--> statement-breakpoint
CREATE TABLE `__new_remote_execution` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`incarnation` integer DEFAULT 1 NOT NULL,
	`machine_id` text NOT NULL,
	`authorization_generation` integer NOT NULL,
	`holder_instance_id` text NOT NULL,
	`run_id` text NOT NULL,
	`chat_id` text NOT NULL,
	`request_id` text NOT NULL,
	`payload_hash` text NOT NULL,
	`operation_json` text NOT NULL,
	`directory_revision` integer,
	`state` text NOT NULL,
	`created_at` integer NOT NULL,
	`dispatch_deadline_at` integer NOT NULL,
	`runtime_deadline_at` integer,
	`max_runtime_ms` integer,
	`runner_token` text,
	`log_state` text DEFAULT 'none' NOT NULL,
	`log_sealed` integer DEFAULT false NOT NULL,
	`produced_through_seq` integer,
	`acknowledged_through_seq` integer,
	`available_from_seq` integer,
	`dispatch_connection_generation` integer,
	`dispatch_seq` integer,
	`dispatched_at` integer,
	`drained_at` integer,
	`terminal_at` integer,
	`failure_reason` text,
	`recovery_reason` text,
	`recovery_reported_at` integer,
	FOREIGN KEY (`project_id`,`environment_id`,`authorization_generation`,`holder_instance_id`) REFERENCES `lease_authorization`(`project_id`,`environment_id`,`generation`,`holder_instance_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`,`holder_instance_id`,`project_id`,`chat_id`) REFERENCES `agent_run`(`id`,`instance_id`,`project_id`,`chat_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`machine_id`,`dispatch_connection_generation`,`dispatch_seq`) REFERENCES `worker_exchange_frame`(`machine_id`,`connection_generation`,`seq`) ON UPDATE no action ON DELETE no action DEFERRABLE INITIALLY DEFERRED,
	CONSTRAINT "remote_execution_check_1" CHECK(typeof(authorization_generation)='integer' AND authorization_generation BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "remote_execution_check_2" CHECK(length(payload_hash)=64 AND payload_hash NOT GLOB '*[^0-9a-f]*'),
	CONSTRAINT "remote_execution_check_3" CHECK(CASE WHEN json_valid(operation_json) THEN json_type(operation_json)='object' ELSE 0 END),
	CONSTRAINT "remote_execution_incarnation_check" CHECK(typeof(incarnation)='integer' AND incarnation >= 1),
	CONSTRAINT "remote_execution_check_4" CHECK(directory_revision IS NULL OR (typeof(directory_revision)='integer' AND directory_revision BETWEEN 1 AND 9007199254740991)),
	CONSTRAINT "remote_execution_check_5" CHECK(state IN ('queued','dispatched','running','draining','succeeded','failed','rejected','timed_out','unknown')),
	CONSTRAINT "remote_execution_check_6" CHECK(typeof(created_at)='integer' AND created_at>=0),
	CONSTRAINT "remote_execution_check_7" CHECK(typeof(dispatch_deadline_at)='integer' AND dispatch_deadline_at>created_at),
	CONSTRAINT "remote_execution_check_8" CHECK(failure_reason IS NULL OR failure_reason IN ('stale_generation','not_holder','authorization_revoked','cancelled','deadline','worker_lost','executor_error','capability_unavailable','directory_unavailable')),
	CONSTRAINT "remote_execution_check_14" CHECK((dispatch_connection_generation IS NULL AND dispatch_seq IS NULL AND dispatched_at IS NULL AND drained_at IS NULL) OR
        (dispatch_connection_generation IS NOT NULL AND typeof(dispatch_connection_generation)='integer' AND dispatch_connection_generation>=1
          AND dispatch_seq IS NOT NULL AND typeof(dispatch_seq)='integer' AND dispatch_seq>=1
          AND dispatched_at IS NOT NULL AND typeof(dispatched_at)='integer' AND dispatched_at>=created_at)),
	CONSTRAINT "remote_execution_check_15" CHECK(drained_at IS NULL OR (typeof(drained_at)='integer' AND dispatched_at IS NOT NULL AND drained_at>=dispatched_at)),
	CONSTRAINT "remote_execution_check_16" CHECK(state NOT IN ('dispatched','running','draining') OR dispatch_connection_generation IS NOT NULL),
	CONSTRAINT "remote_execution_check_17" CHECK(state!='queued' OR dispatch_connection_generation IS NULL),
	CONSTRAINT "remote_execution_check_18" CHECK(state!='succeeded' OR (dispatch_connection_generation IS NOT NULL AND drained_at IS NOT NULL)),
	CONSTRAINT "remote_execution_check_19" CHECK((state IN ('queued','dispatched','running','draining') AND terminal_at IS NULL AND failure_reason IS NULL) OR
        (state='succeeded' AND terminal_at IS NOT NULL AND typeof(terminal_at)='integer' AND terminal_at>=created_at AND failure_reason IS NULL) OR
        (state IN ('failed','rejected','timed_out','unknown') AND terminal_at IS NOT NULL AND typeof(terminal_at)='integer' AND terminal_at>=created_at AND failure_reason IS NOT NULL)),
	CONSTRAINT "remote_execution_check_20" CHECK(runner_token IS NULL OR (length(runner_token)=32 AND runner_token NOT GLOB '*[^0-9a-f]*')),
	CONSTRAINT "remote_execution_check_21" CHECK(log_state IN ('none','partial','full','gap','truncated')),
	CONSTRAINT "remote_execution_check_22" CHECK((max_runtime_ms IS NULL AND runtime_deadline_at IS NULL) OR
        (max_runtime_ms IS NOT NULL AND typeof(max_runtime_ms)='integer' AND max_runtime_ms BETWEEN 1 AND 9007199254740991
          AND runtime_deadline_at IS NOT NULL AND typeof(runtime_deadline_at)='integer'
          AND dispatched_at IS NOT NULL AND runtime_deadline_at>=dispatched_at)),
	CONSTRAINT "remote_execution_check_23" CHECK((produced_through_seq IS NULL OR (typeof(produced_through_seq)='integer' AND produced_through_seq>=1))
        AND (acknowledged_through_seq IS NULL OR (typeof(acknowledged_through_seq)='integer' AND acknowledged_through_seq>=1))
        AND (available_from_seq IS NULL OR (typeof(available_from_seq)='integer' AND available_from_seq>=1))
        AND (acknowledged_through_seq IS NULL OR produced_through_seq IS NOT NULL)
        AND (acknowledged_through_seq IS NULL OR produced_through_seq IS NULL OR acknowledged_through_seq<=produced_through_seq)
        AND (available_from_seq IS NULL OR produced_through_seq IS NULL OR available_from_seq<=produced_through_seq+1)),
	CONSTRAINT "remote_execution_check_24" CHECK(log_state='none' OR produced_through_seq IS NOT NULL),
	CONSTRAINT "remote_execution_check_25" CHECK(log_state!='full' OR acknowledged_through_seq IS NOT NULL)
);
--> statement-breakpoint
INSERT INTO `__new_remote_execution`("id", "project_id", "environment_id", "incarnation", "machine_id", "authorization_generation", "holder_instance_id", "run_id", "chat_id", "request_id", "payload_hash", "operation_json", "directory_revision", "state", "created_at", "dispatch_deadline_at", "runtime_deadline_at", "max_runtime_ms", "runner_token", "log_state", "log_sealed", "produced_through_seq", "acknowledged_through_seq", "available_from_seq", "dispatch_connection_generation", "dispatch_seq", "dispatched_at", "drained_at", "terminal_at", "failure_reason", "recovery_reason", "recovery_reported_at") SELECT src.`id`, src.`project_id`, map.`environment_id`, 1, src.`machine_id`, src.`authorization_generation`, src.`holder_instance_id`, src.`run_id`, src.`chat_id`, src.`request_id`, src.`payload_hash`, src.`operation_json`, src.`directory_revision`, src.`state`, src.`created_at`, src.`dispatch_deadline_at`, src.`runtime_deadline_at`, src.`max_runtime_ms`, src.`runner_token`, src.`log_state`, src.`log_sealed`, src.`produced_through_seq`, src.`acknowledged_through_seq`, src.`available_from_seq`, src.`dispatch_connection_generation`, src.`dispatch_seq`, src.`dispatched_at`, src.`drained_at`, src.`terminal_at`, src.`failure_reason`, src.`recovery_reason`, src.`recovery_reported_at` FROM `remote_execution` src JOIN `__env_machine_map` map ON map.`project_id`=src.`project_id` AND map.`machine_id`=src.`machine_id`;--> statement-breakpoint
DROP TABLE `remote_execution`;--> statement-breakpoint
ALTER TABLE `__new_remote_execution` RENAME TO `remote_execution`;--> statement-breakpoint
CREATE UNIQUE INDEX `remote_execution_holder_instance_id_request_id_unique` ON `remote_execution` (`holder_instance_id`,`request_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `remote_execution_id_project_id_environment_id_authorization_generation_holder_instance_id_unique` ON `remote_execution` (`id`,`project_id`,`environment_id`,`authorization_generation`,`holder_instance_id`);--> statement-breakpoint
CREATE INDEX `remote_execution_scope_idx` ON `remote_execution` (`project_id`,`environment_id`,`created_at`,`id`);--> statement-breakpoint
DROP TABLE `__migration_rekey_guard`;
--> statement-breakpoint
DROP TABLE `__env_machine_map`;
--> statement-breakpoint
CREATE TEMP TABLE `__migration_fk_guard` (`ok` integer NOT NULL CHECK (`ok` = 1));
--> statement-breakpoint
INSERT INTO `__migration_fk_guard` (`ok`)
SELECT CASE WHEN (SELECT COUNT(*) FROM pragma_foreign_key_check) = 0 THEN 1 ELSE 0 END;
--> statement-breakpoint
PRAGMA foreign_keys=ON;
--> statement-breakpoint
DROP TABLE `__migration_fk_guard`;
