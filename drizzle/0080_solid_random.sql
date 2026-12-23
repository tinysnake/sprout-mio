CREATE TABLE `assistant_brain_session` (
	`brain_id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`session_directory` text NOT NULL,
	`session_file` text,
	`seeded_at` integer,
	`history_cursor` text,
	`history_synced_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`brain_id`) REFERENCES `assistant_brain`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistant_brain_session_id_check" CHECK(length(trim("assistant_brain_session"."session_id")) between 1 and 100),
	CONSTRAINT "assistant_brain_session_directory_check" CHECK(length(trim("assistant_brain_session"."session_directory")) between 1 and 1000),
	CONSTRAINT "assistant_brain_session_cursor_check" CHECK("assistant_brain_session"."history_cursor" is null or length(trim("assistant_brain_session"."history_cursor")) between 1 and 200),
	CONSTRAINT "assistant_brain_session_seed_check" CHECK(("assistant_brain_session"."seeded_at" is null and "assistant_brain_session"."history_cursor" is null and "assistant_brain_session"."history_synced_at" is null) or ("assistant_brain_session"."seeded_at" is not null and ("assistant_brain_session"."history_cursor" is null or "assistant_brain_session"."history_synced_at" is not null)))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_session_session_id_unique` ON `assistant_brain_session` (`session_id`);--> statement-breakpoint
CREATE TABLE `assistant_brain_tool_grant` (
	`id` text PRIMARY KEY NOT NULL,
	`secret_hash` text NOT NULL,
	`brain_id` text NOT NULL,
	`task_id` text NOT NULL,
	`attempt_id` text NOT NULL,
	`user_id` text NOT NULL,
	`project_id` text NOT NULL,
	`chat_id` text NOT NULL,
	`issued_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`revoked_at` integer,
	FOREIGN KEY (`attempt_id`,`task_id`) REFERENCES `assistant_brain_attempt`(`id`,`task_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`,`brain_id`) REFERENCES `assistant_brain_task`(`id`,`brain_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`,`user_id`) REFERENCES `project`(`id`,`created_by`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "assistant_brain_tool_grant_hash_check" CHECK(length("assistant_brain_tool_grant"."secret_hash") = 64 and "assistant_brain_tool_grant"."secret_hash" not glob '*[^0-9a-f]*'),
	CONSTRAINT "assistant_brain_tool_grant_time_check" CHECK(typeof("assistant_brain_tool_grant"."issued_at") = 'integer' and "assistant_brain_tool_grant"."issued_at" >= 0 and typeof("assistant_brain_tool_grant"."expires_at") = 'integer' and "assistant_brain_tool_grant"."expires_at" > "assistant_brain_tool_grant"."issued_at" and ("assistant_brain_tool_grant"."revoked_at" is null or (typeof("assistant_brain_tool_grant"."revoked_at") = 'integer' and "assistant_brain_tool_grant"."revoked_at" >= "assistant_brain_tool_grant"."issued_at")))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_tool_grant_secret_unique` ON `assistant_brain_tool_grant` (`secret_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_tool_grant_attempt_unique` ON `assistant_brain_tool_grant` (`attempt_id`);--> statement-breakpoint
DROP TRIGGER IF EXISTS `assistant_brain_task_attempt_count_guard`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `assistant_brain_result_guard_insert`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `assistant_brain_result_guard_update`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `assistant_brain_result_content_json_guard_insert`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `assistant_brain_result_content_json_guard_update`;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_assistant_brain_attempt` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`attempt_number` integer NOT NULL,
	`status` text NOT NULL,
	`model` text,
	`effort` text,
	`consumed_steer_sequence` integer DEFAULT 0 NOT NULL,
	`dispatched_steer_sequence` integer DEFAULT 0 NOT NULL,
	`applied_steer_sequence` integer DEFAULT 0 NOT NULL,
	`executor_id` text,
	`executor_heartbeat_at` integer,
	`submitted_kind` text,
	`submitted_text` text,
	`submitted_steer_sequence` integer DEFAULT 0 NOT NULL,
	`submitted_at` integer,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`cache_read_tokens` integer DEFAULT 0 NOT NULL,
	`cache_write_tokens` integer DEFAULT 0 NOT NULL,
	`total_tokens` integer DEFAULT 0 NOT NULL,
	`error_code` text,
	`error_message` text,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	FOREIGN KEY (`task_id`) REFERENCES `assistant_brain_task`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistant_brain_attempt_number_check" CHECK(typeof("__new_assistant_brain_attempt"."attempt_number") = 'integer' and "__new_assistant_brain_attempt"."attempt_number" between 1 and 3),
	CONSTRAINT "assistant_brain_attempt_consumed_steer_sequence_check" CHECK(typeof("__new_assistant_brain_attempt"."consumed_steer_sequence") = 'integer' and "__new_assistant_brain_attempt"."consumed_steer_sequence" >= 0 and typeof("__new_assistant_brain_attempt"."dispatched_steer_sequence") = 'integer' and "__new_assistant_brain_attempt"."dispatched_steer_sequence" >= 0 and typeof("__new_assistant_brain_attempt"."applied_steer_sequence") = 'integer' and "__new_assistant_brain_attempt"."applied_steer_sequence" >= 0),
	CONSTRAINT "assistant_brain_attempt_submission_check" CHECK(("__new_assistant_brain_attempt"."submitted_kind" is null and "__new_assistant_brain_attempt"."submitted_text" is null and "__new_assistant_brain_attempt"."submitted_at" is null and "__new_assistant_brain_attempt"."submitted_steer_sequence" = 0) or ("__new_assistant_brain_attempt"."submitted_kind" in ('message', 'question') and "__new_assistant_brain_attempt"."submitted_text" is not null and length(trim("__new_assistant_brain_attempt"."submitted_text")) between 1 and 8000 and "__new_assistant_brain_attempt"."submitted_at" is not null and typeof("__new_assistant_brain_attempt"."submitted_steer_sequence") = 'integer' and "__new_assistant_brain_attempt"."submitted_steer_sequence" >= 0)),
	CONSTRAINT "assistant_brain_attempt_executor_check" CHECK(("__new_assistant_brain_attempt"."executor_id" is null and "__new_assistant_brain_attempt"."executor_heartbeat_at" is null) or ("__new_assistant_brain_attempt"."executor_id" is not null and length(trim("__new_assistant_brain_attempt"."executor_id")) between 1 and 200 and ("__new_assistant_brain_attempt"."executor_heartbeat_at" is null or typeof("__new_assistant_brain_attempt"."executor_heartbeat_at") = 'integer'))),
	CONSTRAINT "assistant_brain_attempt_model_check" CHECK("__new_assistant_brain_attempt"."model" is not null and length(trim("__new_assistant_brain_attempt"."model", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200 and "__new_assistant_brain_attempt"."effort" is not null and length(trim("__new_assistant_brain_attempt"."effort", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200),
	CONSTRAINT "assistant_brain_attempt_usage_check" CHECK(typeof("__new_assistant_brain_attempt"."input_tokens") = 'integer' and "__new_assistant_brain_attempt"."input_tokens" >= 0 and typeof("__new_assistant_brain_attempt"."output_tokens") = 'integer' and "__new_assistant_brain_attempt"."output_tokens" >= 0 and typeof("__new_assistant_brain_attempt"."cache_read_tokens") = 'integer' and "__new_assistant_brain_attempt"."cache_read_tokens" >= 0 and typeof("__new_assistant_brain_attempt"."cache_write_tokens") = 'integer' and "__new_assistant_brain_attempt"."cache_write_tokens" >= 0 and typeof("__new_assistant_brain_attempt"."total_tokens") = 'integer' and "__new_assistant_brain_attempt"."total_tokens" >= 0),
	CONSTRAINT "assistant_brain_attempt_error_check" CHECK(("__new_assistant_brain_attempt"."error_code" is null or length(trim("__new_assistant_brain_attempt"."error_code", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100) and ("__new_assistant_brain_attempt"."error_message" is null or length(trim("__new_assistant_brain_attempt"."error_message", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 4000)),
	CONSTRAINT "assistant_brain_attempt_status_check" CHECK((
        ("__new_assistant_brain_attempt"."status" = 'running' and "__new_assistant_brain_attempt"."finished_at" is null and "__new_assistant_brain_attempt"."error_code" is null and "__new_assistant_brain_attempt"."error_message" is null)
        or ("__new_assistant_brain_attempt"."status" = 'succeeded' and "__new_assistant_brain_attempt"."finished_at" is not null and "__new_assistant_brain_attempt"."error_code" is null and "__new_assistant_brain_attempt"."error_message" is null)
        or ("__new_assistant_brain_attempt"."status" = 'failed' and "__new_assistant_brain_attempt"."finished_at" is not null and "__new_assistant_brain_attempt"."error_code" is not null)
        or ("__new_assistant_brain_attempt"."status" = 'cancelled' and "__new_assistant_brain_attempt"."finished_at" is not null and "__new_assistant_brain_attempt"."error_code" is null and "__new_assistant_brain_attempt"."error_message" is null)
      ))
);
--> statement-breakpoint
INSERT INTO `__new_assistant_brain_attempt`("id", "task_id", "attempt_number", "status", "model", "effort", "consumed_steer_sequence", "dispatched_steer_sequence", "applied_steer_sequence", "executor_id", "executor_heartbeat_at", "submitted_kind", "submitted_text", "submitted_steer_sequence", "submitted_at", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "total_tokens", "error_code", "error_message", "started_at", "finished_at") SELECT "id", "task_id", "attempt_number", "status", "model", "effort", "consumed_steer_sequence", 0, 0, NULL, NULL, NULL, NULL, 0, NULL, "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "total_tokens", "error_code", "error_message", "started_at", "finished_at" FROM `assistant_brain_attempt`;--> statement-breakpoint
DROP TABLE `assistant_brain_attempt`;--> statement-breakpoint
ALTER TABLE `__new_assistant_brain_attempt` RENAME TO `assistant_brain_attempt`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_attempt_task_number_unique` ON `assistant_brain_attempt` (`task_id`,`attempt_number`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_attempt_id_task_unique` ON `assistant_brain_attempt` (`id`,`task_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_attempt_running_task_unique` ON `assistant_brain_attempt` (`task_id`) WHERE "assistant_brain_attempt"."status" = 'running';--> statement-breakpoint
CREATE TABLE `__new_assistant_proposal` (
	`id` text PRIMARY KEY NOT NULL,
	`assistant_chat_id` text NOT NULL,
	`source_run_id` text,
	`source_brain_task_id` text,
	`source_brain_attempt_id` text,
	`human_id` text NOT NULL,
	`target` text NOT NULL,
	`target_project_id` text NOT NULL,
	`target_chat_id` text NOT NULL,
	`agent_profile_id` text NOT NULL,
	`instance_id` text NOT NULL,
	`body` text NOT NULL,
	`operation_hash` text NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`confirmed_by` text,
	`confirmed_at` integer,
	`work_message_id` text,
	FOREIGN KEY (`assistant_chat_id`) REFERENCES `chat`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`source_run_id`) REFERENCES `agent_run`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`source_brain_task_id`) REFERENCES `assistant_brain_task`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`source_brain_attempt_id`) REFERENCES `assistant_brain_attempt`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`human_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`target_project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`target_chat_id`) REFERENCES `chat`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`instance_id`) REFERENCES `agent_instance`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "assistant_proposal_source_check" CHECK(("__new_assistant_proposal"."source_run_id" is not null and "__new_assistant_proposal"."source_brain_task_id" is null and "__new_assistant_proposal"."source_brain_attempt_id" is null) or ("__new_assistant_proposal"."source_run_id" is null and "__new_assistant_proposal"."source_brain_task_id" is not null and "__new_assistant_proposal"."source_brain_attempt_id" is not null))
);
--> statement-breakpoint
INSERT INTO `__new_assistant_proposal`("id", "assistant_chat_id", "source_run_id", "source_brain_task_id", "source_brain_attempt_id", "human_id", "target", "target_project_id", "target_chat_id", "agent_profile_id", "instance_id", "body", "operation_hash", "version", "status", "created_at", "expires_at", "confirmed_by", "confirmed_at", "work_message_id") SELECT "id", "assistant_chat_id", "source_run_id", NULL, NULL, "human_id", "target", "target_project_id", "target_chat_id", "agent_profile_id", "instance_id", "body", "operation_hash", "version", "status", "created_at", "expires_at", "confirmed_by", "confirmed_at", "work_message_id" FROM `assistant_proposal`;--> statement-breakpoint
DROP TABLE `assistant_proposal`;--> statement-breakpoint
ALTER TABLE `__new_assistant_proposal` RENAME TO `assistant_proposal`;--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_proposal_work_message_id_unique` ON `assistant_proposal` (`work_message_id`);--> statement-breakpoint
CREATE TABLE `__new_assistant_brain_steer` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`body` text NOT NULL,
	`created_at` integer NOT NULL,
	`delivered_at` integer,
	`delivered_attempt_id` text,
	FOREIGN KEY (`task_id`) REFERENCES `assistant_brain_task`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistant_brain_steer_sequence_check" CHECK(typeof("__new_assistant_brain_steer"."sequence") = 'integer' and "__new_assistant_brain_steer"."sequence" >= 1),
	CONSTRAINT "assistant_brain_steer_body_check" CHECK(length(trim("__new_assistant_brain_steer"."body", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 8000),
	CONSTRAINT "assistant_brain_steer_delivery_check" CHECK(("__new_assistant_brain_steer"."delivered_at" is null and "__new_assistant_brain_steer"."delivered_attempt_id" is null) or ("__new_assistant_brain_steer"."delivered_at" is not null and "__new_assistant_brain_steer"."delivered_attempt_id" is not null and length(trim("__new_assistant_brain_steer"."delivered_attempt_id", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100))
);
--> statement-breakpoint
INSERT INTO `__new_assistant_brain_steer`("id", "task_id", "sequence", "body", "created_at", "delivered_at", "delivered_attempt_id") SELECT "id", "task_id", "sequence", "body", "created_at", NULL, NULL FROM `assistant_brain_steer`;--> statement-breakpoint
DROP TABLE `assistant_brain_steer`;--> statement-breakpoint
ALTER TABLE `__new_assistant_brain_steer` RENAME TO `assistant_brain_steer`;--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_steer_task_sequence_unique` ON `assistant_brain_steer` (`task_id`,`sequence`);--> statement-breakpoint
CREATE TABLE `__new_assistant_event` (
	`id` text PRIMARY KEY NOT NULL,
	`assistant_chat_id` text NOT NULL,
	`event_key` text NOT NULL,
	`fact` text NOT NULL,
	`created_at` integer NOT NULL,
	`message_id` text,
	`suppressed_at` integer,
	`decision_resolved_at` integer,
	`decision_rejected_at` integer,
	`attempts` integer DEFAULT 0 NOT NULL,
	`delivery_mode` text DEFAULT 'public' NOT NULL,
	FOREIGN KEY (`assistant_chat_id`) REFERENCES `chat`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "assistant_event_delivery_mode_check" CHECK("__new_assistant_event"."delivery_mode" in ('public', 'internal'))
);
--> statement-breakpoint
INSERT INTO `__new_assistant_event`("id", "assistant_chat_id", "event_key", "fact", "created_at", "message_id", "suppressed_at", "decision_resolved_at", "decision_rejected_at", "attempts", "delivery_mode") SELECT "id", "assistant_chat_id", "event_key", "fact", "created_at", "message_id", "suppressed_at", "decision_resolved_at", "decision_rejected_at", "attempts", 'public' FROM `assistant_event`;--> statement-breakpoint
DROP TABLE `assistant_event`;--> statement-breakpoint
ALTER TABLE `__new_assistant_event` RENAME TO `assistant_event`;--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_event_message_id_unique` ON `assistant_event` (`message_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_event_key_unique` ON `assistant_event` (`assistant_chat_id`,`event_key`);--> statement-breakpoint
CREATE INDEX `assistant_event_pending_idx` ON `assistant_event` (`message_id`,`suppressed_at`);--> statement-breakpoint
CREATE TRIGGER `assistant_proposal_operation_immutable` BEFORE UPDATE ON assistant_proposal
WHEN NEW.id IS NOT OLD.id OR NEW.assistant_chat_id IS NOT OLD.assistant_chat_id OR NEW.source_run_id IS NOT OLD.source_run_id OR NEW.source_brain_task_id IS NOT OLD.source_brain_task_id OR NEW.source_brain_attempt_id IS NOT OLD.source_brain_attempt_id OR NEW.human_id IS NOT OLD.human_id OR NEW.target IS NOT OLD.target OR NEW.target_project_id IS NOT OLD.target_project_id OR NEW.target_chat_id IS NOT OLD.target_chat_id OR NEW.agent_profile_id IS NOT OLD.agent_profile_id OR NEW.instance_id IS NOT OLD.instance_id OR NEW.body IS NOT OLD.body OR NEW.operation_hash IS NOT OLD.operation_hash OR NEW.version IS NOT OLD.version OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at IS NOT OLD.expires_at
BEGIN SELECT RAISE(ABORT, 'assistant operation is immutable'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_confirmation_immutable` BEFORE UPDATE ON assistant_proposal WHEN OLD.confirmed_at IS NOT NULL AND (NEW.confirmed_at IS NOT OLD.confirmed_at OR NEW.confirmed_by IS NOT OLD.confirmed_by OR NEW.work_message_id IS NOT OLD.work_message_id) BEGIN SELECT RAISE(ABORT, 'assistant confirmation is immutable'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_confirmation_human` BEFORE UPDATE ON assistant_proposal WHEN NEW.status = 'submitted' AND (NEW.confirmed_by IS NOT NEW.human_id OR NEW.confirmed_at IS NULL OR NEW.work_message_id IS NULL) BEGIN SELECT RAISE(ABORT, 'assistant confirmation requires Human receipt'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_event_fact_immutable` BEFORE UPDATE ON assistant_event WHEN NEW.id IS NOT OLD.id OR NEW.assistant_chat_id IS NOT OLD.assistant_chat_id OR NEW.event_key IS NOT OLD.event_key OR NEW.fact IS NOT OLD.fact OR NEW.created_at IS NOT OLD.created_at OR NEW.delivery_mode IS NOT OLD.delivery_mode BEGIN SELECT RAISE(ABORT, 'assistant fact is immutable'); END;--> statement-breakpoint
DROP TRIGGER IF EXISTS `assistant_brain_task_started_at_immutable`;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_task_started_at_immutable` BEFORE UPDATE OF started_at ON assistant_brain_task
WHEN OLD.status NOT IN ('completed', 'failed', 'cancelled') AND NOT (
  NEW.started_at IS OLD.started_at
  OR (OLD.started_at IS NULL AND NEW.started_at IS NOT NULL AND OLD.status = 'queued' AND NEW.status = 'running')
  OR (OLD.status = 'queued' AND NEW.status = 'failed' AND NEW.started_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM assistant_brain_attempt a
    WHERE a.task_id = OLD.id AND a.attempt_number = 1 AND a.status = 'failed' AND a.started_at = NEW.started_at
  ))
)
BEGIN SELECT RAISE(ABORT, 'assistant_brain_task_started_at_immutable'); END;--> statement-breakpoint
DROP TRIGGER IF EXISTS `assistant_brain_task_status_transition_guard`;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_task_status_transition_guard` BEFORE UPDATE OF status ON assistant_brain_task
WHEN OLD.status NOT IN ('completed', 'failed', 'cancelled') AND NOT (
  OLD.status = NEW.status
  OR (OLD.status = 'queued' AND NEW.status IN ('running', 'cancelled'))
  OR (OLD.status = 'queued' AND NEW.status = 'failed' AND EXISTS (
    SELECT 1 FROM assistant_brain_attempt a
    WHERE a.task_id = OLD.id AND a.attempt_number = 1 AND a.status = 'failed' AND a.started_at = NEW.started_at
  ))
  OR (OLD.status = 'running' AND NEW.status IN ('retrying', 'completed', 'failed', 'cancelled'))
  OR (OLD.status = 'retrying' AND NEW.status IN ('running', 'cancelled'))
)
BEGIN SELECT RAISE(ABORT, 'assistant_brain_task_status_transition_invalid'); END;--> statement-breakpoint
DROP TRIGGER IF EXISTS `assistant_brain_task_attempt_count_guard`;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_task_attempt_count_guard` BEFORE UPDATE OF status, attempt_count ON assistant_brain_task
WHEN OLD.status NOT IN ('completed', 'failed', 'cancelled') AND NOT (
  (OLD.status = NEW.status AND NEW.attempt_count = OLD.attempt_count)
  OR (
    OLD.status = 'queued' AND NEW.status = 'running'
    AND OLD.attempt_count = 0 AND NEW.attempt_count = 1
    AND NOT EXISTS (SELECT 1 FROM assistant_brain_attempt WHERE task_id = OLD.id)
  )
  OR (
    OLD.status = 'queued' AND NEW.status = 'failed'
    AND OLD.attempt_count = 0 AND NEW.attempt_count = 1
    AND EXISTS (SELECT 1 FROM assistant_brain_attempt WHERE task_id = OLD.id AND attempt_number = 1 AND status = 'failed')
  )
  OR (
    OLD.status = 'retrying' AND NEW.status = 'running'
    AND OLD.attempt_count BETWEEN 1 AND 2
    AND NEW.attempt_count = OLD.attempt_count + 1
    AND (SELECT count(*) FROM assistant_brain_attempt WHERE task_id = OLD.id) = OLD.attempt_count
    AND (SELECT COALESCE(max(attempt_number), 0) FROM assistant_brain_attempt WHERE task_id = OLD.id) = OLD.attempt_count
  )
  OR (
    OLD.status <> NEW.status AND NEW.status IN ('retrying', 'completed', 'failed', 'cancelled')
    AND NEW.attempt_count = OLD.attempt_count
  )
)
BEGIN SELECT RAISE(ABORT, 'assistant_brain_task_attempt_count_invalid'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_terminal_attempt_immutable` BEFORE UPDATE ON assistant_brain_attempt
WHEN OLD.status IN ('succeeded', 'failed', 'cancelled')
BEGIN SELECT RAISE(ABORT, 'assistant_brain_terminal_attempt_immutable'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_attempt_identity_immutable` BEFORE UPDATE OF id, task_id, attempt_number, model, effort, started_at ON assistant_brain_attempt
WHEN OLD.status = 'running' AND (NEW.id IS NOT OLD.id OR NEW.task_id IS NOT OLD.task_id OR NEW.attempt_number IS NOT OLD.attempt_number OR NEW.model IS NOT OLD.model OR NEW.effort IS NOT OLD.effort OR NEW.started_at IS NOT OLD.started_at)
BEGIN SELECT RAISE(ABORT, 'assistant_brain_attempt_identity_immutable'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_attempt_status_transition_guard` BEFORE UPDATE OF status ON assistant_brain_attempt
WHEN OLD.status = 'running' AND NOT (NEW.status IN ('running', 'succeeded', 'failed', 'cancelled'))
BEGIN SELECT RAISE(ABORT, 'assistant_brain_attempt_status_transition_invalid'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_attempt_insert_guard` BEFORE INSERT ON assistant_brain_attempt
WHEN NOT (
  (NEW.status = 'running'
    AND NEW.consumed_steer_sequence = 0 AND NEW.dispatched_steer_sequence = 0 AND NEW.applied_steer_sequence = 0 AND NEW.submitted_steer_sequence = 0
    AND NEW.submitted_kind IS NULL AND NEW.submitted_text IS NULL AND NEW.submitted_at IS NULL
    AND NEW.executor_id IS NULL AND NEW.executor_heartbeat_at IS NULL
    AND NEW.attempt_number = (SELECT COALESCE(max(attempt_number), 0) + 1 FROM assistant_brain_attempt WHERE task_id = NEW.task_id)
    AND EXISTS (SELECT 1 FROM assistant_brain_task t WHERE t.id = NEW.task_id AND t.status = 'running' AND t.attempt_count = NEW.attempt_number AND NEW.model IS t.model AND NEW.effort IS t.effort))
  OR (NEW.status = 'failed'
    AND NEW.attempt_number = 1
    AND NEW.consumed_steer_sequence = 0 AND NEW.dispatched_steer_sequence = 0 AND NEW.applied_steer_sequence = 0 AND NEW.submitted_steer_sequence = 0
    AND NEW.submitted_kind IS NULL AND NEW.submitted_text IS NULL AND NEW.submitted_at IS NULL
    AND NEW.executor_id IS NULL AND NEW.executor_heartbeat_at IS NULL
    AND EXISTS (SELECT 1 FROM assistant_brain_task t WHERE t.id = NEW.task_id AND t.status = 'queued' AND t.attempt_count = 0 AND NEW.model IS t.model AND NEW.effort IS t.effort)
    AND NOT EXISTS (SELECT 1 FROM assistant_brain_attempt WHERE task_id = NEW.task_id))
)
BEGIN SELECT RAISE(ABORT, 'assistant_brain_attempt_requires_running_current_task'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_attempt_succeeded_watermark_guard` BEFORE UPDATE OF status, consumed_steer_sequence ON assistant_brain_attempt
WHEN OLD.status = 'running' AND NEW.status = 'succeeded'
  AND NEW.consumed_steer_sequence <> COALESCE((SELECT max(sequence) FROM assistant_brain_steer WHERE task_id = NEW.task_id), 0)
BEGIN SELECT RAISE(ABORT, 'assistant_brain_attempt_succeeded_watermark_invalid'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_attempt_watermark_bounds_guard` BEFORE UPDATE OF status, consumed_steer_sequence ON assistant_brain_attempt
WHEN OLD.status = 'running' AND NEW.status <> 'succeeded'
  AND NEW.consumed_steer_sequence > COALESCE((SELECT max(sequence) FROM assistant_brain_steer WHERE task_id = NEW.task_id), 0)
BEGIN SELECT RAISE(ABORT, 'assistant_brain_attempt_consumed_watermark_out_of_range'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_steer_insert_guard` BEFORE INSERT ON assistant_brain_steer
WHEN NOT EXISTS (SELECT 1 FROM assistant_brain_task t WHERE t.id = NEW.task_id AND t.status IN ('running', 'retrying'))
  OR NEW.sequence <> COALESCE((SELECT max(sequence) FROM assistant_brain_steer WHERE task_id = NEW.task_id), 0) + 1
BEGIN SELECT RAISE(ABORT, 'assistant_brain_steer_requires_active_task_current_sequence'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_steer_immutable` BEFORE UPDATE ON assistant_brain_steer
WHEN NEW.id IS NOT OLD.id OR NEW.task_id IS NOT OLD.task_id OR NEW.sequence IS NOT OLD.sequence OR NEW.body IS NOT OLD.body OR NEW.created_at IS NOT OLD.created_at
  OR NOT (
    (NEW.delivered_at IS OLD.delivered_at AND NEW.delivered_attempt_id IS OLD.delivered_attempt_id)
    OR (OLD.delivered_at IS NULL AND NEW.delivered_at IS NOT NULL AND EXISTS (
      SELECT 1 FROM assistant_brain_attempt a
      WHERE a.id = NEW.delivered_attempt_id AND a.task_id = NEW.task_id AND a.status = 'running'
    ))
  )
BEGIN SELECT RAISE(ABORT, 'assistant_brain_steer_immutable'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_result_guard_insert` BEFORE INSERT ON assistant_brain_result
WHEN NOT EXISTS (
  SELECT 1 FROM assistant_brain_task t
  JOIN assistant_brain_attempt a ON a.task_id = t.id
  WHERE t.id = NEW.task_id AND t.brain_id = NEW.brain_id AND a.id = NEW.attempt_id
    AND t.status = 'completed' AND a.status = 'succeeded'
    AND a.attempt_number = t.attempt_count
    AND a.attempt_number = (SELECT max(attempt_number) FROM assistant_brain_attempt WHERE task_id = t.id)
    AND a.model IS t.model AND a.effort IS t.effort
    AND a.consumed_steer_sequence = NEW.consumed_steer_sequence
    AND NEW.consumed_steer_sequence = COALESCE((SELECT max(sequence) FROM assistant_brain_steer WHERE task_id = t.id), 0)
)
BEGIN SELECT RAISE(ABORT, 'assistant_brain_result_requires_completed_task_succeeded_attempt'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_result_guard_update` BEFORE UPDATE ON assistant_brain_result
WHEN NOT EXISTS (
  SELECT 1 FROM assistant_brain_task t
  JOIN assistant_brain_attempt a ON a.task_id = t.id
  WHERE t.id = NEW.task_id AND t.brain_id = NEW.brain_id AND a.id = NEW.attempt_id
    AND t.status = 'completed' AND a.status = 'succeeded'
    AND a.attempt_number = t.attempt_count
    AND a.attempt_number = (SELECT max(attempt_number) FROM assistant_brain_attempt WHERE task_id = t.id)
    AND a.model IS t.model AND a.effort IS t.effort
    AND a.consumed_steer_sequence = NEW.consumed_steer_sequence
    AND NEW.consumed_steer_sequence = COALESCE((SELECT max(sequence) FROM assistant_brain_steer WHERE task_id = t.id), 0)
)
BEGIN SELECT RAISE(ABORT, 'assistant_brain_result_requires_completed_task_succeeded_attempt'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_result_content_json_guard_insert` BEFORE INSERT ON assistant_brain_result
WHEN CASE
  WHEN json_valid(NEW.content)
    AND json_type(NEW.content) = 'object'
    AND json_extract(NEW.content, '$.kind') IN ('message', 'question')
  THEN (
    (SELECT count(*) FROM json_each(NEW.content))
      <> (SELECT count(DISTINCT key) FROM json_each(NEW.content))
    OR EXISTS (SELECT 1 FROM json_each(NEW.content) WHERE key NOT IN ('kind', 'text'))
  )
  ELSE 0
END
BEGIN SELECT RAISE(ABORT, 'assistant_brain_result_content_keys_invalid'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_result_content_json_guard_update` BEFORE UPDATE OF content ON assistant_brain_result
WHEN CASE
  WHEN json_valid(NEW.content)
    AND json_type(NEW.content) = 'object'
    AND json_extract(NEW.content, '$.kind') IN ('message', 'question')
  THEN (
    (SELECT count(*) FROM json_each(NEW.content))
      <> (SELECT count(DISTINCT key) FROM json_each(NEW.content))
    OR EXISTS (SELECT 1 FROM json_each(NEW.content) WHERE key NOT IN ('kind', 'text'))
  )
  ELSE 0
END
BEGIN SELECT RAISE(ABORT, 'assistant_brain_result_content_keys_invalid'); END;