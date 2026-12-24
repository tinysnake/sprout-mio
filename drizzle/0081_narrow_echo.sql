DROP TRIGGER IF EXISTS "chat_member_identity_immutable";--> statement-breakpoint
DROP TRIGGER IF EXISTS "task_insert_proposed";--> statement-breakpoint
DROP TRIGGER IF EXISTS "task_status_transition";--> statement-breakpoint
DROP TRIGGER IF EXISTS "task_revision_monotone";--> statement-breakpoint
DROP TRIGGER IF EXISTS "task_event_no_update";--> statement-breakpoint
DROP TRIGGER IF EXISTS "task_event_no_delete";--> statement-breakpoint
DROP TRIGGER IF EXISTS "task_checklist_append_position";--> statement-breakpoint
DROP TRIGGER IF EXISTS "task_checklist_identity_immutable";--> statement-breakpoint
DROP TRIGGER IF EXISTS "task_checklist_no_delete";--> statement-breakpoint
DROP TRIGGER IF EXISTS "turn_context_identity_insert";--> statement-breakpoint
DROP TRIGGER IF EXISTS "turn_context_immutable";--> statement-breakpoint
DROP TRIGGER IF EXISTS "turn_context_delivery_transition";--> statement-breakpoint
DROP TRIGGER IF EXISTS "turn_context_no_delete";--> statement-breakpoint
DROP TRIGGER IF EXISTS "webhook_trigger_no_delete";--> statement-breakpoint
DROP TRIGGER IF EXISTS "agent_run_input_assistant_context_immutable";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_watch_consent_immutable";--> statement-breakpoint
DROP TRIGGER IF EXISTS "feishu_route_immutable";--> statement-breakpoint
DROP TRIGGER IF EXISTS "feishu_route_activation_required";--> statement-breakpoint
DROP TRIGGER IF EXISTS "delegation_result_size_guard";--> statement-breakpoint
DROP TRIGGER IF EXISTS "delegation_result_size_guard_update";--> statement-breakpoint
DROP TRIGGER IF EXISTS "agent_profile_purpose_immutable";--> statement-breakpoint
DROP TRIGGER IF EXISTS "webhook_trigger_no_update";--> statement-breakpoint
DROP TRIGGER IF EXISTS "automation_receipt_source_guard";--> statement-breakpoint
DROP TRIGGER IF EXISTS "automation_rule_source_immutable";--> statement-breakpoint
DROP TRIGGER IF EXISTS "environment_lease_generation_monotone";--> statement-breakpoint
DROP TRIGGER IF EXISTS "lease_grant_run_instance_guard";--> statement-breakpoint
DROP TRIGGER IF EXISTS "lease_grant_run_instance_guard_update";--> statement-breakpoint
DROP TRIGGER IF EXISTS "chat_kind_immutable";--> statement-breakpoint
DROP TRIGGER IF EXISTS "agent_run_input_assistant_context_valid";--> statement-breakpoint
DROP TRIGGER IF EXISTS "agent_run_no_task_assistant";--> statement-breakpoint
DROP TRIGGER IF EXISTS "agent_run_no_task_assistant_update";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_message_no_delete";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_message_no_update";--> statement-breakpoint
DROP TRIGGER IF EXISTS "message_assistant_no_delete";--> statement-breakpoint
DROP TRIGGER IF EXISTS "message_assistant_no_update";--> statement-breakpoint
DROP TRIGGER IF EXISTS "message_automation_no_delete";--> statement-breakpoint
DROP TRIGGER IF EXISTS "message_automation_no_update";--> statement-breakpoint
DROP TRIGGER IF EXISTS "message_task_append_guard";--> statement-breakpoint
DROP TRIGGER IF EXISTS "message_task_no_delete";--> statement-breakpoint
DROP TRIGGER IF EXISTS "message_task_no_update";--> statement-breakpoint
DROP TRIGGER IF EXISTS "task_event_boundary";--> statement-breakpoint
DROP TRIGGER IF EXISTS "task_finished_record";--> statement-breakpoint
DROP TRIGGER IF EXISTS "task_input_admission_guard";--> statement-breakpoint
DROP TRIGGER IF EXISTS "task_input_admission_guard_insert";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_brain_terminal_task_status_immutable";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_brain_task_identity_immutable";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_brain_task_model_snapshot_immutable";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_brain_result_identity_immutable";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_brain_event_payload_json_guard_insert";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_brain_event_payload_json_guard_update";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_brain_event_identity_immutable";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_proposal_operation_immutable";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_confirmation_immutable";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_confirmation_human";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_event_fact_immutable";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_brain_task_started_at_immutable";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_brain_task_status_transition_guard";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_brain_task_attempt_count_guard";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_brain_terminal_attempt_immutable";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_brain_attempt_identity_immutable";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_brain_attempt_status_transition_guard";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_brain_attempt_insert_guard";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_brain_attempt_succeeded_watermark_guard";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_brain_attempt_watermark_bounds_guard";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_brain_steer_insert_guard";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_brain_steer_immutable";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_brain_result_guard_insert";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_brain_result_guard_update";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_brain_result_content_json_guard_insert";--> statement-breakpoint
DROP TRIGGER IF EXISTS "assistant_brain_result_content_json_guard_update";--> statement-breakpoint
CREATE TABLE `assistant_brain_human_intent` (
	`source_message_id` text PRIMARY KEY NOT NULL,
	`brain_id` text,
	`action` text NOT NULL,
	`target_task_id` text,
	`changed` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`source_message_id`) REFERENCES `message`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`brain_id`) REFERENCES `assistant_brain`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`target_task_id`) REFERENCES `assistant_brain_task`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`target_task_id`,`brain_id`) REFERENCES `assistant_brain_task`(`id`,`brain_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "assistant_brain_human_intent_action_check" CHECK("assistant_brain_human_intent"."action" in ('cancel_active', 'dispatch') and ("assistant_brain_human_intent"."action" <> 'dispatch' or "assistant_brain_human_intent"."target_task_id" is not null) and ("assistant_brain_human_intent"."target_task_id" is null or "assistant_brain_human_intent"."brain_id" is not null) and ("assistant_brain_human_intent"."changed" = 0 or ("assistant_brain_human_intent"."changed" = 1 and "assistant_brain_human_intent"."action" = 'cancel_active' and "assistant_brain_human_intent"."target_task_id" is not null))),
	CONSTRAINT "assistant_brain_human_intent_target_check" CHECK("assistant_brain_human_intent"."target_task_id" is null or length(trim("assistant_brain_human_intent"."target_task_id", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100)
);
--> statement-breakpoint
CREATE TABLE `assistant_brain_usage_receipt` (
	`attempt_id` text NOT NULL,
	`receipt_id` text NOT NULL,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`cache_read_tokens` integer DEFAULT 0 NOT NULL,
	`cache_write_tokens` integer DEFAULT 0 NOT NULL,
	`total_tokens` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`attempt_id`, `receipt_id`),
	FOREIGN KEY (`attempt_id`) REFERENCES `assistant_brain_attempt`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistant_brain_usage_receipt_id_check" CHECK(length(trim("assistant_brain_usage_receipt"."receipt_id")) between 1 and 200),
	CONSTRAINT "assistant_brain_usage_receipt_usage_check" CHECK(typeof("assistant_brain_usage_receipt"."input_tokens") = 'integer' and "assistant_brain_usage_receipt"."input_tokens" >= 0 and typeof("assistant_brain_usage_receipt"."output_tokens") = 'integer' and "assistant_brain_usage_receipt"."output_tokens" >= 0 and typeof("assistant_brain_usage_receipt"."cache_read_tokens") = 'integer' and "assistant_brain_usage_receipt"."cache_read_tokens" >= 0 and typeof("assistant_brain_usage_receipt"."cache_write_tokens") = 'integer' and "assistant_brain_usage_receipt"."cache_write_tokens" >= 0 and typeof("assistant_brain_usage_receipt"."total_tokens") = 'integer' and "assistant_brain_usage_receipt"."total_tokens" >= 0)
);
--> statement-breakpoint
CREATE TABLE `assistant_brain_wake` (
	`task_id` text PRIMARY KEY NOT NULL,
	`state` text NOT NULL,
	`attempts` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `assistant_brain_task`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistant_brain_wake_state_check" CHECK("assistant_brain_wake"."state" in ('active', 'consumed', 'retained', 'stopped', 'exhausted') and ("assistant_brain_wake"."state" <> 'exhausted' or "assistant_brain_wake"."attempts" = 3)),
	CONSTRAINT "assistant_brain_wake_attempts_check" CHECK(typeof("assistant_brain_wake"."attempts") = 'integer' and "assistant_brain_wake"."attempts" between 1 and 3)
);
--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_assistant_brain_attempt` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`attempt_number` integer NOT NULL,
	`status` text NOT NULL,
	`phase` text DEFAULT 'execution' NOT NULL,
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
	CONSTRAINT "assistant_brain_attempt_phase_check" CHECK("__new_assistant_brain_attempt"."phase" = 'execution' or ("__new_assistant_brain_attempt"."phase" = 'preflight' and "__new_assistant_brain_attempt"."status" = 'failed' and "__new_assistant_brain_attempt"."attempt_number" = 1 and "__new_assistant_brain_attempt"."executor_id" is null and "__new_assistant_brain_attempt"."submitted_at" is null and "__new_assistant_brain_attempt"."consumed_steer_sequence" = 0 and "__new_assistant_brain_attempt"."dispatched_steer_sequence" = 0 and "__new_assistant_brain_attempt"."applied_steer_sequence" = 0 and "__new_assistant_brain_attempt"."input_tokens" = 0 and "__new_assistant_brain_attempt"."output_tokens" = 0 and "__new_assistant_brain_attempt"."cache_read_tokens" = 0 and "__new_assistant_brain_attempt"."cache_write_tokens" = 0 and "__new_assistant_brain_attempt"."total_tokens" = 0)),
	CONSTRAINT "assistant_brain_attempt_model_check" CHECK((("__new_assistant_brain_attempt"."phase" = 'preflight' and ("__new_assistant_brain_attempt"."model" is null or ("__new_assistant_brain_attempt"."model" is not null and length(trim("__new_assistant_brain_attempt"."model", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200)) and ("__new_assistant_brain_attempt"."effort" is null or ("__new_assistant_brain_attempt"."effort" is not null and length(trim("__new_assistant_brain_attempt"."effort", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200))) or ("__new_assistant_brain_attempt"."phase" = 'execution' and "__new_assistant_brain_attempt"."model" is not null and length(trim("__new_assistant_brain_attempt"."model", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200 and "__new_assistant_brain_attempt"."effort" is not null and length(trim("__new_assistant_brain_attempt"."effort", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200))),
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
INSERT INTO `__new_assistant_brain_attempt`("id", "task_id", "attempt_number", "status", "phase", "model", "effort", "consumed_steer_sequence", "dispatched_steer_sequence", "applied_steer_sequence", "executor_id", "executor_heartbeat_at", "submitted_kind", "submitted_text", "submitted_steer_sequence", "submitted_at", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "total_tokens", "error_code", "error_message", "started_at", "finished_at") SELECT "id", "task_id", "attempt_number", "status", 'execution', "model", "effort", "consumed_steer_sequence", "dispatched_steer_sequence", "applied_steer_sequence", "executor_id", "executor_heartbeat_at", "submitted_kind", "submitted_text", "submitted_steer_sequence", "submitted_at", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "total_tokens", "error_code", "error_message", "started_at", "finished_at" FROM `assistant_brain_attempt`;--> statement-breakpoint
DROP TABLE `assistant_brain_attempt`;--> statement-breakpoint
ALTER TABLE `__new_assistant_brain_attempt` RENAME TO `assistant_brain_attempt`;--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_attempt_task_number_unique` ON `assistant_brain_attempt` (`task_id`,`attempt_number`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_attempt_id_task_unique` ON `assistant_brain_attempt` (`id`,`task_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_attempt_running_task_unique` ON `assistant_brain_attempt` (`task_id`) WHERE "assistant_brain_attempt"."status" = 'running';--> statement-breakpoint
CREATE TABLE `__new_assistant_brain_task` (
	`id` text PRIMARY KEY NOT NULL,
	`brain_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`status` text NOT NULL,
	`brief` text NOT NULL,
	`context` text NOT NULL,
	`source_message_id` text,
	`dedup_key` text,
	`source_message_rowid` integer DEFAULT 0 NOT NULL,
	`model` text,
	`effort` text,
	`attempt_count` integer DEFAULT 0 NOT NULL,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`cache_read_tokens` integer DEFAULT 0 NOT NULL,
	`cache_write_tokens` integer DEFAULT 0 NOT NULL,
	`total_tokens` integer DEFAULT 0 NOT NULL,
	`error_code` text,
	`error_message` text,
	`cancel_reason` text,
	`queued_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	`next_attempt_at` integer,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`brain_id`) REFERENCES `assistant_brain`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`source_message_id`) REFERENCES `message`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "assistant_brain_task_sequence_check" CHECK(typeof("__new_assistant_brain_task"."sequence") = 'integer' and "__new_assistant_brain_task"."sequence" >= 1),
	CONSTRAINT "assistant_brain_task_brief_check" CHECK(length(trim("__new_assistant_brain_task"."brief", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 8000),
	CONSTRAINT "assistant_brain_task_dedup_key_check" CHECK(("__new_assistant_brain_task"."source_message_id" is null or "__new_assistant_brain_task"."dedup_key" is not null) and ("__new_assistant_brain_task"."dedup_key" is null or (length("__new_assistant_brain_task"."dedup_key") = 64 and "__new_assistant_brain_task"."dedup_key" not glob '*[^0-9a-f]*'))),
	CONSTRAINT "assistant_brain_task_source_watermark_check" CHECK(typeof("__new_assistant_brain_task"."source_message_rowid") = 'integer' and "__new_assistant_brain_task"."source_message_rowid" >= 0 and ("__new_assistant_brain_task"."source_message_id" is null or "__new_assistant_brain_task"."source_message_rowid" > 0)),
	CONSTRAINT "assistant_brain_task_context_check" CHECK(json_valid("__new_assistant_brain_task"."context") and json_type("__new_assistant_brain_task"."context") = 'array'),
	CONSTRAINT "assistant_brain_task_model_check" CHECK(("__new_assistant_brain_task"."model" is null or length(trim("__new_assistant_brain_task"."model", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200) and ("__new_assistant_brain_task"."effort" is null or length(trim("__new_assistant_brain_task"."effort", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200)),
	CONSTRAINT "assistant_brain_task_attempt_count_check" CHECK(typeof("__new_assistant_brain_task"."attempt_count") = 'integer' and "__new_assistant_brain_task"."attempt_count" between 0 and 3),
	CONSTRAINT "assistant_brain_task_usage_check" CHECK(typeof("__new_assistant_brain_task"."input_tokens") = 'integer' and "__new_assistant_brain_task"."input_tokens" >= 0 and typeof("__new_assistant_brain_task"."output_tokens") = 'integer' and "__new_assistant_brain_task"."output_tokens" >= 0 and typeof("__new_assistant_brain_task"."cache_read_tokens") = 'integer' and "__new_assistant_brain_task"."cache_read_tokens" >= 0 and typeof("__new_assistant_brain_task"."cache_write_tokens") = 'integer' and "__new_assistant_brain_task"."cache_write_tokens" >= 0 and typeof("__new_assistant_brain_task"."total_tokens") = 'integer' and "__new_assistant_brain_task"."total_tokens" >= 0),
	CONSTRAINT "assistant_brain_task_error_check" CHECK(("__new_assistant_brain_task"."error_code" is null or length(trim("__new_assistant_brain_task"."error_code", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100) and ("__new_assistant_brain_task"."error_message" is null or length(trim("__new_assistant_brain_task"."error_message", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 4000)),
	CONSTRAINT "assistant_brain_task_cancel_reason_check" CHECK("__new_assistant_brain_task"."cancel_reason" is null or "__new_assistant_brain_task"."cancel_reason" in ('user', 'assistant_removed', 'chat_archived')),
	CONSTRAINT "assistant_brain_task_status_check" CHECK((
        ("__new_assistant_brain_task"."status" = 'queued' and "__new_assistant_brain_task"."started_at" is null and "__new_assistant_brain_task"."finished_at" is null and "__new_assistant_brain_task"."next_attempt_at" is null and "__new_assistant_brain_task"."cancel_reason" is null and "__new_assistant_brain_task"."error_code" is null and "__new_assistant_brain_task"."error_message" is null and "__new_assistant_brain_task"."attempt_count" = 0)
        or ("__new_assistant_brain_task"."status" = 'running' and "__new_assistant_brain_task"."started_at" is not null and "__new_assistant_brain_task"."finished_at" is null and "__new_assistant_brain_task"."next_attempt_at" is null and "__new_assistant_brain_task"."cancel_reason" is null and "__new_assistant_brain_task"."error_code" is null and "__new_assistant_brain_task"."error_message" is null and "__new_assistant_brain_task"."attempt_count" between 1 and 3 and "__new_assistant_brain_task"."model" is not null and length(trim("__new_assistant_brain_task"."model", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200 and "__new_assistant_brain_task"."effort" is not null and length(trim("__new_assistant_brain_task"."effort", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200)
        or ("__new_assistant_brain_task"."status" = 'retrying' and "__new_assistant_brain_task"."started_at" is not null and "__new_assistant_brain_task"."finished_at" is null and "__new_assistant_brain_task"."next_attempt_at" is not null and "__new_assistant_brain_task"."cancel_reason" is null and "__new_assistant_brain_task"."error_code" is not null and "__new_assistant_brain_task"."attempt_count" between 1 and 2 and "__new_assistant_brain_task"."model" is not null and length(trim("__new_assistant_brain_task"."model", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200 and "__new_assistant_brain_task"."effort" is not null and length(trim("__new_assistant_brain_task"."effort", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200)
        or ("__new_assistant_brain_task"."status" = 'completed' and "__new_assistant_brain_task"."started_at" is not null and "__new_assistant_brain_task"."finished_at" is not null and "__new_assistant_brain_task"."next_attempt_at" is null and "__new_assistant_brain_task"."cancel_reason" is null and "__new_assistant_brain_task"."error_code" is null and "__new_assistant_brain_task"."error_message" is null and "__new_assistant_brain_task"."attempt_count" between 1 and 3 and "__new_assistant_brain_task"."model" is not null and length(trim("__new_assistant_brain_task"."model", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200 and "__new_assistant_brain_task"."effort" is not null and length(trim("__new_assistant_brain_task"."effort", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200)
        or ("__new_assistant_brain_task"."status" = 'failed' and "__new_assistant_brain_task"."started_at" is not null and "__new_assistant_brain_task"."finished_at" is not null and "__new_assistant_brain_task"."next_attempt_at" is null and "__new_assistant_brain_task"."cancel_reason" is null and "__new_assistant_brain_task"."error_code" is not null and "__new_assistant_brain_task"."attempt_count" between 1 and 3 and ("__new_assistant_brain_task"."model" is null or ("__new_assistant_brain_task"."model" is not null and length(trim("__new_assistant_brain_task"."model", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200)) and ("__new_assistant_brain_task"."effort" is null or ("__new_assistant_brain_task"."effort" is not null and length(trim("__new_assistant_brain_task"."effort", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200)))
        or ("__new_assistant_brain_task"."status" = 'cancelled' and (("__new_assistant_brain_task"."started_at" is null and "__new_assistant_brain_task"."attempt_count" = 0) or ("__new_assistant_brain_task"."started_at" is not null and "__new_assistant_brain_task"."attempt_count" between 1 and 3 and "__new_assistant_brain_task"."model" is not null and length(trim("__new_assistant_brain_task"."model", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200 and "__new_assistant_brain_task"."effort" is not null and length(trim("__new_assistant_brain_task"."effort", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200)) and "__new_assistant_brain_task"."finished_at" is not null and "__new_assistant_brain_task"."next_attempt_at" is null and "__new_assistant_brain_task"."cancel_reason" is not null and "__new_assistant_brain_task"."error_code" is null and "__new_assistant_brain_task"."error_message" is null)
      ))
);
--> statement-breakpoint
INSERT INTO `__new_assistant_brain_task`("id", "brain_id", "sequence", "status", "brief", "context", "source_message_id", "dedup_key", "source_message_rowid", "model", "effort", "attempt_count", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "total_tokens", "error_code", "error_message", "cancel_reason", "queued_at", "started_at", "finished_at", "next_attempt_at", "updated_at") SELECT "id", "brain_id", "sequence", "status", "brief", "context", NULL, NULL, COALESCE((SELECT max(m.rowid) FROM message m JOIN assistant_brain b ON b.assistant_chat_id=m.chat_id WHERE b.id=assistant_brain_task.brain_id AND m.sender_kind='human' AND m.created_at <= CAST(assistant_brain_task.queued_at / 1000 AS INTEGER)), 0), "model", "effort", "attempt_count", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "total_tokens", "error_code", "error_message", "cancel_reason", "queued_at", "started_at", "finished_at", "next_attempt_at", "updated_at" FROM `assistant_brain_task`;--> statement-breakpoint
DROP TABLE `assistant_brain_task`;--> statement-breakpoint
ALTER TABLE `__new_assistant_brain_task` RENAME TO `assistant_brain_task`;--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_task_brain_sequence_unique` ON `assistant_brain_task` (`brain_id`,`sequence`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_task_source_dedup_unique` ON `assistant_brain_task` (`brain_id`,`source_message_id`,`dedup_key`) WHERE "assistant_brain_task"."source_message_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_task_id_brain_unique` ON `assistant_brain_task` (`id`,`brain_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_task_active_unique` ON `assistant_brain_task` (`brain_id`) WHERE "assistant_brain_task"."status" in ('running', 'retrying');--> statement-breakpoint
CREATE INDEX `assistant_brain_task_queue_idx` ON `assistant_brain_task` (`brain_id`,`status`,`sequence`);--> statement-breakpoint
CREATE INDEX `assistant_brain_task_retry_idx` ON `assistant_brain_task` (`status`,`next_attempt_at`);--> statement-breakpoint
CREATE TABLE `__new_message` (
	`id` text PRIMARY KEY NOT NULL,
	`chat_id` text NOT NULL,
	`sender_kind` text NOT NULL,
	`sender_id` text NOT NULL,
	`body` text NOT NULL,
	`assistant_event_id` text,
	`assistant_proposal_id` text,
	`automation_trigger_id` text,
	`task_id` text,
	`task_project_id` text,
	`task_record_seq` integer,
	`task_record_kind` text,
	`task_reference_message_id` text,
	`task_author_run_id` text,
	`task_assignment_revision` integer,
	`task_governance_revision` integer,
	`task_start_recipient_id` text,
	`delegation_id` text,
	`delegation_prompt_for_chat_id` text,
	`system_event_id` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`chat_id`) REFERENCES `chat`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`assistant_event_id`) REFERENCES `assistant_event`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`assistant_proposal_id`) REFERENCES `assistant_proposal`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`automation_trigger_id`) REFERENCES `webhook_trigger`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`task_author_run_id`) REFERENCES `agent_run`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`delegation_prompt_for_chat_id`) REFERENCES `chat`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`system_event_id`) REFERENCES `system_collab_event`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`automation_trigger_id`,`id`,`chat_id`) REFERENCES `webhook_trigger`(`id`,`message_id`,`chat_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`task_id`,`task_project_id`) REFERENCES `task`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`chat_id`,`task_project_id`) REFERENCES `chat`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`task_reference_message_id`,`chat_id`) REFERENCES `message`(`id`,`chat_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "message_sender_kind_check" CHECK("__new_message"."sender_kind" in ('human', 'agent', 'automation', 'assistant_event', 'assistant_work', 'assistant_brain_wake', 'delegation_event', 'system_event')),
	CONSTRAINT "message_assistant_brain_wake_shape_check" CHECK("__new_message"."sender_kind" <> 'assistant_brain_wake' or (length(trim("__new_message"."sender_id")) between 1 and 100 and "__new_message"."delegation_id" is null and "__new_message"."delegation_prompt_for_chat_id" is null)),
	CONSTRAINT "message_automation_shape_check" CHECK(("__new_message"."sender_kind"='automation' and "__new_message"."automation_trigger_id" is not null and "__new_message"."sender_id"="__new_message"."automation_trigger_id" and "__new_message"."task_id" is null) or ("__new_message"."sender_kind"<>'automation' and "__new_message"."automation_trigger_id" is null)),
	CONSTRAINT "message_assistant_source_check" CHECK(("__new_message"."sender_kind"='assistant_event' and "__new_message"."assistant_event_id"="__new_message"."sender_id" and "__new_message"."assistant_event_id" is not null and "__new_message"."assistant_proposal_id" is null and "__new_message"."task_id" is null) or ("__new_message"."sender_kind"='assistant_work' and "__new_message"."assistant_proposal_id"="__new_message"."sender_id" and "__new_message"."assistant_proposal_id" is not null and "__new_message"."assistant_event_id" is null and "__new_message"."task_id" is null) or ("__new_message"."sender_kind" not in ('assistant_event','assistant_work') and "__new_message"."assistant_event_id" is null and "__new_message"."assistant_proposal_id" is null)),
	CONSTRAINT "message_system_event_source_check" CHECK(("__new_message"."sender_kind" = 'system_event' and "__new_message"."system_event_id" = "__new_message"."sender_id" and "__new_message"."system_event_id" is not null and "__new_message"."assistant_event_id" is null and "__new_message"."assistant_proposal_id" is null) or ("__new_message"."sender_kind" <> 'system_event' and "__new_message"."system_event_id" is null)),
	CONSTRAINT "message_task_shape_check" CHECK((
      ("__new_message"."task_id" is null and "__new_message"."task_project_id" is null and "__new_message"."task_record_seq" is null
        and "__new_message"."task_record_kind" is null and "__new_message"."task_reference_message_id" is null
        and "__new_message"."task_author_run_id" is null and "__new_message"."task_assignment_revision" is null
        and "__new_message"."task_governance_revision" is null and "__new_message"."task_start_recipient_id" is null)
      or ("__new_message"."task_id" is not null and "__new_message"."task_project_id" is not null
        and "__new_message"."task_record_seq" is not null and typeof("__new_message"."task_record_seq")='integer'
        and "__new_message"."task_record_seq" between 1 and 9007199254740991
        and "__new_message"."task_record_kind" is not null and "__new_message"."task_record_kind" in ('start','progress','correction')
        and length(trim("__new_message"."body")) between 1 and 8000
        and (("__new_message"."sender_kind"='human' and "__new_message"."task_author_run_id" is null)
          or ("__new_message"."sender_kind"='agent' and "__new_message"."task_author_run_id" is not null))
        and (("__new_message"."task_record_kind"='start' and "__new_message"."sender_kind"='human'
          and "__new_message"."task_reference_message_id" is null
          and typeof("__new_message"."task_assignment_revision")='integer' and "__new_message"."task_assignment_revision" between 0 and 9007199254740991
          and typeof("__new_message"."task_governance_revision")='integer' and "__new_message"."task_governance_revision" between 0 and 9007199254740991
          and "__new_message"."task_start_recipient_id" is not null and length(trim("__new_message"."task_start_recipient_id"))>0)
        or ("__new_message"."task_record_kind" in ('progress','correction') and "__new_message"."task_assignment_revision" is null
          and "__new_message"."task_governance_revision" is null and "__new_message"."task_start_recipient_id" is null)))
    ))
);
--> statement-breakpoint
INSERT INTO `__new_message`(rowid, "id", "chat_id", "sender_kind", "sender_id", "body", "assistant_event_id", "assistant_proposal_id", "automation_trigger_id", "task_id", "task_project_id", "task_record_seq", "task_record_kind", "task_reference_message_id", "task_author_run_id", "task_assignment_revision", "task_governance_revision", "task_start_recipient_id", "delegation_id", "delegation_prompt_for_chat_id", "system_event_id", "created_at") SELECT rowid, "id", "chat_id", "sender_kind", "sender_id", "body", "assistant_event_id", "assistant_proposal_id", "automation_trigger_id", "task_id", "task_project_id", "task_record_seq", "task_record_kind", "task_reference_message_id", "task_author_run_id", "task_assignment_revision", "task_governance_revision", "task_start_recipient_id", "delegation_id", "delegation_prompt_for_chat_id", "system_event_id", "created_at" FROM `message`;--> statement-breakpoint
DROP TABLE `message`;--> statement-breakpoint
ALTER TABLE `__new_message` RENAME TO `message`;--> statement-breakpoint
CREATE INDEX `message_system_event_idx` ON `message` (`system_event_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `message_assistant_event_unique` ON `message` (`assistant_event_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `message_delegation_event_unique` ON `message` (`delegation_id`) WHERE "message"."sender_kind" = 'delegation_event';--> statement-breakpoint
CREATE UNIQUE INDEX `message_assistant_proposal_unique` ON `message` (`assistant_proposal_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `message_assistant_brain_wake_unique` ON `message` (`chat_id`,`sender_id`) WHERE "message"."sender_kind" = 'assistant_brain_wake';--> statement-breakpoint
CREATE INDEX `message_chat_created_at_idx` ON `message` (`chat_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `message_id_chat_unique` ON `message` (`id`,`chat_id`);--> statement-breakpoint
CREATE INDEX `message_delegation_prompt_idx` ON `message` (`delegation_prompt_for_chat_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `message_task_seq_unique` ON `message` (`task_id`,`task_record_seq`);--> statement-breakpoint
CREATE TABLE `__new_assistant_brain_result` (
	`id` text PRIMARY KEY NOT NULL,
	`brain_id` text NOT NULL,
	`task_id` text NOT NULL,
	`attempt_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`kind` text NOT NULL,
	`content` text NOT NULL,
	`consumed_steer_sequence` integer DEFAULT 0 NOT NULL,
	`delivery_status` text DEFAULT 'pending' NOT NULL,
	`created_at` integer NOT NULL,
	`delivered_at` integer,
	`acknowledged_at` integer,
	`superseded_at` integer,
	`superseded_reason` text,
	`answered_by_task_id` text,
	`delivery_claim_run_id` text,
	`claimed_at` integer,
	`delivered_message_id` text,
	`legacy_delivery` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`brain_id`) REFERENCES `assistant_brain`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`delivery_claim_run_id`) REFERENCES `agent_run`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`delivered_message_id`) REFERENCES `message`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`task_id`,`brain_id`) REFERENCES `assistant_brain_task`(`id`,`brain_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`attempt_id`,`task_id`) REFERENCES `assistant_brain_attempt`(`id`,`task_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`answered_by_task_id`,`brain_id`) REFERENCES `assistant_brain_task`(`id`,`brain_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistant_brain_result_sequence_check" CHECK(typeof("__new_assistant_brain_result"."sequence") = 'integer' and "__new_assistant_brain_result"."sequence" >= 1),
	CONSTRAINT "assistant_brain_result_kind_check" CHECK("__new_assistant_brain_result"."kind" in ('message', 'question')),
	CONSTRAINT "assistant_brain_result_consumed_steer_sequence_check" CHECK(typeof("__new_assistant_brain_result"."consumed_steer_sequence") = 'integer' and "__new_assistant_brain_result"."consumed_steer_sequence" >= 0),
	CONSTRAINT "assistant_brain_result_content_check" CHECK(json_valid("__new_assistant_brain_result"."content") and json_type("__new_assistant_brain_result"."content") IS 'object' and json_type("__new_assistant_brain_result"."content", '$.kind') IS 'text' and json_extract("__new_assistant_brain_result"."content", '$.kind') in ('message', 'question') and json_extract("__new_assistant_brain_result"."content", '$.kind') = "__new_assistant_brain_result"."kind" and json_type("__new_assistant_brain_result"."content", '$.text') IS 'text' and length(trim(json_extract("__new_assistant_brain_result"."content", '$.text'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 8000),
	CONSTRAINT "assistant_brain_result_answer_check" CHECK("__new_assistant_brain_result"."answered_by_task_id" is null or ("__new_assistant_brain_result"."kind" = 'question' and "__new_assistant_brain_result"."answered_by_task_id" <> "__new_assistant_brain_result"."task_id" and "__new_assistant_brain_result"."delivery_status" <> 'superseded')),
	CONSTRAINT "assistant_brain_result_superseded_reason_check" CHECK("__new_assistant_brain_result"."superseded_reason" is null or length(trim("__new_assistant_brain_result"."superseded_reason", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 500),
	CONSTRAINT "assistant_brain_result_delivery_check" CHECK((
        ("__new_assistant_brain_result"."delivery_status" = 'pending' and "__new_assistant_brain_result"."delivered_at" is null and "__new_assistant_brain_result"."acknowledged_at" is null and "__new_assistant_brain_result"."superseded_at" is null and "__new_assistant_brain_result"."superseded_reason" is null)
        or ("__new_assistant_brain_result"."delivery_status" = 'delivered' and "__new_assistant_brain_result"."delivered_at" is not null and "__new_assistant_brain_result"."acknowledged_at" is null and "__new_assistant_brain_result"."superseded_at" is null and "__new_assistant_brain_result"."superseded_reason" is null)
        or ("__new_assistant_brain_result"."delivery_status" = 'acknowledged' and "__new_assistant_brain_result"."delivered_at" is not null and "__new_assistant_brain_result"."acknowledged_at" is not null and "__new_assistant_brain_result"."superseded_at" is null and "__new_assistant_brain_result"."superseded_reason" is null)
        or ("__new_assistant_brain_result"."delivery_status" = 'superseded' and "__new_assistant_brain_result"."answered_by_task_id" is null and "__new_assistant_brain_result"."delivered_at" is null and "__new_assistant_brain_result"."acknowledged_at" is null and "__new_assistant_brain_result"."superseded_at" is not null and "__new_assistant_brain_result"."superseded_reason" is not null)
      )),
	CONSTRAINT "assistant_brain_result_delivery_binding_check" CHECK((
        ("__new_assistant_brain_result"."delivery_claim_run_id" is null and "__new_assistant_brain_result"."claimed_at" is null)
        or ("__new_assistant_brain_result"."delivery_status" = 'pending' and "__new_assistant_brain_result"."delivery_claim_run_id" is not null and typeof("__new_assistant_brain_result"."claimed_at") = 'integer' and "__new_assistant_brain_result"."claimed_at" >= 0)
      ) and (
        ("__new_assistant_brain_result"."delivery_status" in ('pending', 'superseded') and "__new_assistant_brain_result"."delivered_message_id" is null)
        or ("__new_assistant_brain_result"."delivery_status" in ('delivered', 'acknowledged') and ("__new_assistant_brain_result"."delivered_message_id" is not null or "__new_assistant_brain_result"."legacy_delivery" = 1))
      )),
	CONSTRAINT "assistant_brain_result_legacy_delivery_check" CHECK(typeof("__new_assistant_brain_result"."legacy_delivery") = 'integer' and "__new_assistant_brain_result"."legacy_delivery" in (0, 1) and ("__new_assistant_brain_result"."legacy_delivery" = 0 or ("__new_assistant_brain_result"."delivery_status" in ('delivered', 'acknowledged') and "__new_assistant_brain_result"."delivered_message_id" is null and "__new_assistant_brain_result"."delivered_at" is not null)))
);
--> statement-breakpoint
INSERT INTO `__new_assistant_brain_result`("id", "brain_id", "task_id", "attempt_id", "sequence", "kind", "content", "consumed_steer_sequence", "delivery_status", "created_at", "delivered_at", "acknowledged_at", "superseded_at", "superseded_reason", "answered_by_task_id", "delivery_claim_run_id", "claimed_at", "delivered_message_id", "legacy_delivery") SELECT "id", "brain_id", "task_id", "attempt_id", "sequence", "kind", "content", "consumed_steer_sequence", "delivery_status", "created_at", "delivered_at", "acknowledged_at", "superseded_at", "superseded_reason", "answered_by_task_id", NULL, NULL, NULL, CASE WHEN delivery_status IN ('delivered','acknowledged') THEN 1 ELSE 0 END FROM `assistant_brain_result`;--> statement-breakpoint
DROP TABLE `assistant_brain_result`;--> statement-breakpoint
ALTER TABLE `__new_assistant_brain_result` RENAME TO `assistant_brain_result`;--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_result_task_unique` ON `assistant_brain_result` (`task_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_result_brain_sequence_unique` ON `assistant_brain_result` (`brain_id`,`sequence`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_result_answer_task_unique` ON `assistant_brain_result` (`answered_by_task_id`);--> statement-breakpoint
CREATE INDEX `assistant_brain_result_delivery_idx` ON `assistant_brain_result` (`brain_id`,`delivery_status`,`sequence`);--> statement-breakpoint
CREATE INDEX `assistant_brain_result_claim_run_idx` ON `assistant_brain_result` (`delivery_claim_run_id`);--> statement-breakpoint
CREATE TABLE `__new_assistant_brain_steer` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`body` text NOT NULL,
	`source_message_id` text,
	`created_at` integer NOT NULL,
	`delivered_at` integer,
	`delivered_attempt_id` text,
	FOREIGN KEY (`task_id`) REFERENCES `assistant_brain_task`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`source_message_id`) REFERENCES `message`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`delivered_attempt_id`,`task_id`) REFERENCES `assistant_brain_attempt`(`id`,`task_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "assistant_brain_steer_sequence_check" CHECK(typeof("__new_assistant_brain_steer"."sequence") = 'integer' and "__new_assistant_brain_steer"."sequence" >= 1),
	CONSTRAINT "assistant_brain_steer_body_check" CHECK(length(trim("__new_assistant_brain_steer"."body", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 8000),
	CONSTRAINT "assistant_brain_steer_delivery_check" CHECK(("__new_assistant_brain_steer"."delivered_at" is null and "__new_assistant_brain_steer"."delivered_attempt_id" is null) or ("__new_assistant_brain_steer"."delivered_at" is not null and "__new_assistant_brain_steer"."delivered_attempt_id" is not null and length(trim("__new_assistant_brain_steer"."delivered_attempt_id", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100))
);
--> statement-breakpoint
INSERT INTO `__new_assistant_brain_steer`("id", "task_id", "sequence", "body", "source_message_id", "created_at", "delivered_at", "delivered_attempt_id") SELECT "id", "task_id", "sequence", "body", (SELECT m.id FROM message m JOIN assistant_brain b ON b.assistant_chat_id=m.chat_id JOIN assistant_brain_task t ON t.id=assistant_brain_steer.task_id WHERE b.id=t.brain_id AND m.sender_kind='human' AND m.created_at <= CAST(assistant_brain_steer.created_at / 1000 AS INTEGER) AND m.rowid > t.source_message_rowid ORDER BY m.rowid DESC LIMIT 1), "created_at", "delivered_at", "delivered_attempt_id" FROM `assistant_brain_steer`;--> statement-breakpoint
DROP TABLE `assistant_brain_steer`;--> statement-breakpoint
ALTER TABLE `__new_assistant_brain_steer` RENAME TO `assistant_brain_steer`;--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_steer_task_sequence_unique` ON `assistant_brain_steer` (`task_id`,`sequence`);
--> statement-breakpoint
INSERT INTO assistant_brain_usage_receipt (attempt_id,receipt_id,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,total_tokens,created_at) SELECT id,'legacy-baseline',input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,total_tokens,started_at FROM assistant_brain_attempt WHERE input_tokens+output_tokens+cache_read_tokens+cache_write_tokens+total_tokens>0;--> statement-breakpoint
CREATE TRIGGER chat_member_identity_immutable BEFORE UPDATE ON chat_member
BEGIN
  SELECT RAISE(ABORT, 'chat_member_identity_immutable');
END;--> statement-breakpoint
CREATE TRIGGER task_insert_proposed BEFORE INSERT ON task WHEN NEW.status<>'proposed' OR NEW.chat_id IS NOT NULL OR NEW.revision<>1 OR NEW.assignment_revision<>0 BEGIN SELECT RAISE(ABORT,'task_invalid_transition'); END;--> statement-breakpoint
CREATE TRIGGER task_status_transition BEFORE UPDATE OF status ON task WHEN NOT (NEW.status=OLD.status OR (OLD.status='proposed' AND NEW.status IN ('assigned','canceled')) OR (OLD.status='assigned' AND NEW.status IN ('proposed','finished','canceled')) OR (OLD.status IN ('finished','canceled') AND NEW.status='assigned')) BEGIN SELECT RAISE(ABORT,'task_invalid_transition'); END;--> statement-breakpoint
CREATE TRIGGER task_revision_monotone BEFORE UPDATE ON task WHEN NEW.revision<>OLD.revision+1 OR NEW.assignment_revision<OLD.assignment_revision BEGIN SELECT RAISE(ABORT,'task_revision_conflict'); END;--> statement-breakpoint
CREATE TRIGGER task_event_no_update BEFORE UPDATE ON task_event BEGIN SELECT RAISE(ABORT,'task_event_immutable'); END;--> statement-breakpoint
CREATE TRIGGER task_event_no_delete BEFORE DELETE ON task_event BEGIN SELECT RAISE(ABORT,'task_event_immutable'); END;--> statement-breakpoint
CREATE TRIGGER task_checklist_append_position BEFORE INSERT ON task_checklist_item WHEN NEW.position<>(SELECT coalesce(max(position),0)+1 FROM task_checklist_item WHERE task_id=NEW.task_id) BEGIN SELECT RAISE(ABORT,'task_checklist_invalid'); END;--> statement-breakpoint
CREATE TRIGGER task_checklist_identity_immutable BEFORE UPDATE ON task_checklist_item WHEN NEW.id<>OLD.id OR NEW.task_id<>OLD.task_id OR NEW.position<>OLD.position OR NEW.created_at<>OLD.created_at OR (OLD.removed_at IS NOT NULL AND (NEW.removed_at IS NOT OLD.removed_at OR NEW.body<>OLD.body OR NEW.checked<>OLD.checked)) BEGIN SELECT RAISE(ABORT,'task_checklist_invalid'); END;--> statement-breakpoint
CREATE TRIGGER task_checklist_no_delete BEFORE DELETE ON task_checklist_item BEGIN SELECT RAISE(ABORT,'task_checklist_invalid'); END;--> statement-breakpoint
CREATE TRIGGER turn_context_identity_insert BEFORE INSERT ON turn_context
WHEN NOT EXISTS (SELECT 1 FROM agent_run r WHERE r.id = NEW.run_id AND r.project_id = NEW.project_id AND r.instance_id = NEW.instance_id)
BEGIN SELECT RAISE(ABORT, 'turn_context_identity_mismatch'); END;--> statement-breakpoint
CREATE TRIGGER turn_context_immutable BEFORE UPDATE OF run_id, project_id, instance_id, serialized_text, content_hash, basis_revision, captured_at, record ON turn_context
BEGIN SELECT RAISE(ABORT, 'turn_context_immutable'); END;--> statement-breakpoint
CREATE TRIGGER turn_context_delivery_transition BEFORE UPDATE OF delivery_state, submitted_at, failure_code ON turn_context
WHEN (OLD.delivery_state <> 'prepared' AND (NEW.delivery_state <> OLD.delivery_state OR NEW.submitted_at IS NOT OLD.submitted_at OR NEW.failure_code IS NOT OLD.failure_code))
BEGIN SELECT RAISE(ABORT, 'turn_context_delivery_final'); END;--> statement-breakpoint
CREATE TRIGGER turn_context_no_delete BEFORE DELETE ON turn_context
BEGIN SELECT RAISE(ABORT, 'turn_context_immutable'); END;--> statement-breakpoint
CREATE TRIGGER webhook_trigger_no_delete BEFORE DELETE ON webhook_trigger BEGIN SELECT RAISE(ABORT,'webhook_trigger_immutable'); END;--> statement-breakpoint
CREATE TRIGGER agent_run_input_assistant_context_immutable
BEFORE UPDATE ON agent_run_input
WHEN (OLD.assistant_context IS NOT NULL AND NEW.assistant_context IS NOT OLD.assistant_context
  AND NOT (OLD.assistant_context_submitted_at IS NULL AND NEW.run_id <> OLD.run_id AND NEW.assistant_context IS NULL))
  OR (OLD.assistant_context_submitted_at IS NOT NULL AND NEW.assistant_context_submitted_at IS NOT OLD.assistant_context_submitted_at)
BEGIN
  SELECT RAISE(ABORT, 'assistant_input_context_immutable');
END;--> statement-breakpoint
CREATE TRIGGER assistant_watch_consent_immutable BEFORE UPDATE ON assistant_watch WHEN NEW.assistant_chat_id IS NOT OLD.assistant_chat_id OR NEW.target_project_id IS NOT OLD.target_project_id OR NEW.target_chat_id IS NOT OLD.target_chat_id OR NEW.consented_by IS NOT OLD.consented_by OR NEW.consented_at IS NOT OLD.consented_at OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NOT OLD.revoked_at) BEGIN SELECT RAISE(ABORT, 'assistant watch consent is immutable'); END;--> statement-breakpoint
CREATE TRIGGER feishu_route_immutable BEFORE UPDATE ON feishu_route
WHEN NEW.id IS NOT OLD.id OR NEW.human_id IS NOT OLD.human_id OR NEW.revision IS NOT OLD.revision OR NEW.app_id IS NOT OLD.app_id OR NEW.tenant_key IS NOT OLD.tenant_key OR NEW.open_id IS NOT OLD.open_id OR NEW.project_id IS NOT OLD.project_id OR NEW.chat_id IS NOT OLD.chat_id OR NEW.opened_at_ms IS NOT OLD.opened_at_ms OR (OLD.closed_at_ms IS NOT NULL AND NEW.closed_at_ms IS NOT OLD.closed_at_ms)
BEGIN SELECT RAISE(ABORT, 'feishu route is immutable'); END;--> statement-breakpoint
CREATE TRIGGER feishu_route_activation_required BEFORE INSERT ON feishu_route
WHEN NEW.opened_at_ms <= 0
BEGIN SELECT RAISE(ABORT, 'feishu route activation required'); END;--> statement-breakpoint
CREATE TRIGGER `delegation_result_size_guard` BEFORE INSERT ON delegation_result
WHEN length(CAST(NEW.content AS BLOB)) <> NEW.byte_size OR NEW.byte_size > 262144
BEGIN
  SELECT RAISE(ABORT, 'delegation_result_size_mismatch');
END;--> statement-breakpoint
CREATE TRIGGER `delegation_result_size_guard_update` BEFORE UPDATE OF content, byte_size ON delegation_result
WHEN length(CAST(NEW.content AS BLOB)) <> NEW.byte_size OR NEW.byte_size > 262144
BEGIN
  SELECT RAISE(ABORT, 'delegation_result_size_mismatch');
END;--> statement-breakpoint
CREATE TRIGGER agent_profile_purpose_immutable BEFORE UPDATE OF purpose ON agent_profile WHEN NEW.purpose != OLD.purpose BEGIN SELECT RAISE(ABORT, 'agent purpose is immutable'); END;--> statement-breakpoint
CREATE TRIGGER webhook_trigger_no_update BEFORE UPDATE ON webhook_trigger BEGIN SELECT RAISE(ABORT,'webhook_trigger_immutable'); END;--> statement-breakpoint
CREATE TRIGGER `automation_receipt_source_guard` BEFORE INSERT ON webhook_trigger WHEN NEW.source NOT IN ('webhook','cron') OR NOT EXISTS (SELECT 1 FROM webhook_rule r WHERE r.id=NEW.rule_id AND r.source=NEW.source) OR (NEW.source='cron' AND NOT coalesce(json_type(NEW.snapshot,'$.cron.expression')='text' AND json_type(NEW.snapshot,'$.cron.timezone')='text' AND ((NEW.mode='live' AND json_type(NEW.snapshot,'$.cron.scheduledAt')='text') OR (NEW.mode='trial' AND json_type(NEW.snapshot,'$.cron.scheduledAt')='null')),0)) OR (NEW.source='webhook' AND json_type(NEW.snapshot,'$.cron') IS NOT NULL) BEGIN SELECT RAISE(ABORT,'automation_receipt_source_invalid'); END;--> statement-breakpoint
CREATE TRIGGER automation_rule_source_immutable BEFORE UPDATE OF source ON webhook_rule WHEN NEW.source<>OLD.source BEGIN SELECT RAISE(ABORT,'automation_rule_source_immutable'); END;--> statement-breakpoint
CREATE TRIGGER `environment_lease_generation_monotone` BEFORE UPDATE OF generation ON `environment_lease`
WHEN NEW.generation<OLD.generation OR NEW.generation>OLD.generation+1
  BEGIN SELECT RAISE(ABORT,'lease generation must advance by one'); END;--> statement-breakpoint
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
CREATE TRIGGER `chat_kind_immutable` BEFORE UPDATE OF kind, project_id, id, created_by ON chat
WHEN NEW.kind <> OLD.kind OR NEW.project_id <> OLD.project_id OR
     NEW.id <> OLD.id OR NEW.created_by <> OLD.created_by
BEGIN
  SELECT RAISE(ABORT, 'chat_identity_immutable');
END;--> statement-breakpoint
CREATE TRIGGER agent_run_input_assistant_context_valid
BEFORE UPDATE ON agent_run_input
WHEN NEW.assistant_context IS NOT NULL AND (
  NOT json_valid(NEW.assistant_context)
  OR json_extract(NEW.assistant_context, '$.runId') IS NOT NEW.run_id
  OR json_extract(NEW.assistant_context, '$.messageId') IS NOT NEW.message_id
  OR length(json_extract(NEW.assistant_context, '$.contentHash')) IS NOT 64
  OR length(CAST(json_extract(NEW.assistant_context, '$.serializedText') AS BLOB)) > 8192
  OR (NEW.assistant_context_submitted_at IS NOT NULL AND NEW.disposition <> 'delivered')
)
BEGIN
  SELECT RAISE(ABORT, 'assistant_input_context_invalid');
END;--> statement-breakpoint
CREATE TRIGGER agent_run_no_task_assistant BEFORE INSERT ON agent_run WHEN NEW.assistant_message_id IS NOT NULL AND EXISTS (SELECT 1 FROM message WHERE id=NEW.assistant_message_id AND task_id IS NOT NULL) BEGIN SELECT RAISE(ABORT,'task_record_not_assistant'); END;--> statement-breakpoint
CREATE TRIGGER agent_run_no_task_assistant_update BEFORE UPDATE OF assistant_message_id ON agent_run WHEN NEW.assistant_message_id IS NOT NULL AND EXISTS (SELECT 1 FROM message WHERE id=NEW.assistant_message_id AND task_id IS NOT NULL) BEGIN SELECT RAISE(ABORT,'task_record_not_assistant'); END;--> statement-breakpoint
CREATE TRIGGER assistant_message_no_delete BEFORE DELETE ON message WHEN OLD.sender_kind IN ('assistant_event', 'assistant_work') BEGIN SELECT RAISE(ABORT, 'assistant messages are immutable'); END;--> statement-breakpoint
CREATE TRIGGER assistant_message_no_update BEFORE UPDATE ON message WHEN OLD.sender_kind IN ('assistant_event', 'assistant_work') BEGIN SELECT RAISE(ABORT, 'assistant messages are immutable'); END;--> statement-breakpoint
CREATE TRIGGER message_assistant_no_delete BEFORE DELETE ON message WHEN OLD.sender_kind IN ('assistant_event','assistant_work') BEGIN SELECT RAISE(ABORT,'assistant_message_immutable'); END;--> statement-breakpoint
CREATE TRIGGER message_assistant_no_update BEFORE UPDATE ON message WHEN OLD.sender_kind IN ('assistant_event','assistant_work') OR NEW.sender_kind IN ('assistant_event','assistant_work') BEGIN SELECT RAISE(ABORT,'assistant_message_immutable'); END;--> statement-breakpoint
CREATE TRIGGER message_automation_no_delete BEFORE DELETE ON message WHEN OLD.sender_kind='automation' BEGIN SELECT RAISE(ABORT,'automation_message_immutable'); END;--> statement-breakpoint
CREATE TRIGGER message_automation_no_update BEFORE UPDATE ON message WHEN OLD.sender_kind='automation' OR NEW.sender_kind='automation' BEGIN SELECT RAISE(ABORT,'automation_message_immutable'); END;--> statement-breakpoint
CREATE TRIGGER message_task_append_guard BEFORE INSERT ON message WHEN NEW.task_id IS NOT NULL AND (NOT EXISTS (SELECT 1 FROM task t WHERE t.id=NEW.task_id AND t.project_id=NEW.task_project_id AND t.chat_id=NEW.chat_id AND ((NEW.task_record_kind IN ('start','progress') AND t.status='assigned') OR (NEW.task_record_kind='correction' AND t.status='finished' AND NEW.sender_kind='human'))) OR NEW.task_record_seq<>(SELECT coalesce(max(task_record_seq),0)+1 FROM message WHERE task_id=NEW.task_id) OR (NEW.sender_kind='agent' AND NOT EXISTS (SELECT 1 FROM agent_run r JOIN agent_instance i ON i.id=r.instance_id AND i.project_id=r.project_id AND i.chat_id=r.chat_id WHERE r.id=NEW.task_author_run_id AND r.status IN ('queued','running') AND r.project_id=NEW.task_project_id AND r.chat_id=NEW.chat_id AND i.agent_profile_id=NEW.sender_id))) BEGIN SELECT RAISE(ABORT,'task_record_invalid'); END;--> statement-breakpoint
CREATE TRIGGER message_task_no_delete BEFORE DELETE ON message WHEN OLD.task_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'task_record_immutable'); END;--> statement-breakpoint
CREATE TRIGGER message_task_no_update BEFORE UPDATE ON message WHEN OLD.task_id IS NOT NULL OR NEW.task_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'task_record_immutable'); END;--> statement-breakpoint
CREATE TRIGGER task_event_boundary BEFORE INSERT ON task_event WHEN NOT EXISTS (SELECT 1 FROM task t WHERE t.id=NEW.task_id AND t.project_id=NEW.project_id AND t.revision=NEW.seq AND t.status=NEW.to_status AND t.chat_id IS NEW.to_chat_id AND NEW.record_seq_at_event IS (SELECT max(task_record_seq) FROM message WHERE task_id=t.id)) BEGIN SELECT RAISE(ABORT,'task_event_invalid'); END;--> statement-breakpoint
CREATE TRIGGER task_finished_record BEFORE UPDATE ON task WHEN NEW.status='finished' AND NOT EXISTS (SELECT 1 FROM message WHERE task_id=NEW.id AND task_record_seq=(SELECT max(task_record_seq) FROM message WHERE task_id=NEW.id) AND task_record_kind IN ('progress','correction')) BEGIN SELECT RAISE(ABORT,'task_record_required'); END;--> statement-breakpoint
CREATE TRIGGER task_input_admission_guard BEFORE UPDATE ON agent_run_input WHEN (OLD.admitted_at IS NOT NULL AND (NEW.admitted_at IS NOT OLD.admitted_at OR NEW.message_id<>OLD.message_id)) OR (NEW.admitted_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM message WHERE id=NEW.message_id AND (task_record_kind='start' OR sender_kind IN ('automation','assistant_work')))) BEGIN SELECT RAISE(ABORT,'task_input_invalid'); END;--> statement-breakpoint
CREATE TRIGGER task_input_admission_guard_insert BEFORE INSERT ON agent_run_input WHEN NEW.admitted_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM message WHERE id=NEW.message_id AND (task_record_kind='start' OR sender_kind IN ('automation','assistant_work'))) BEGIN SELECT RAISE(ABORT,'task_input_invalid'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_terminal_task_status_immutable` BEFORE UPDATE ON assistant_brain_task
WHEN OLD.status IN ('completed', 'failed', 'cancelled') AND (NEW.id IS NOT OLD.id OR NEW.brain_id IS NOT OLD.brain_id OR NEW.sequence IS NOT OLD.sequence OR NEW.status IS NOT OLD.status OR NEW.brief IS NOT OLD.brief OR NEW.context IS NOT OLD.context OR NEW.model IS NOT OLD.model OR NEW.effort IS NOT OLD.effort OR NEW.attempt_count IS NOT OLD.attempt_count OR NEW.error_code IS NOT OLD.error_code OR NEW.error_message IS NOT OLD.error_message OR NEW.cancel_reason IS NOT OLD.cancel_reason OR NEW.queued_at IS NOT OLD.queued_at OR NEW.started_at IS NOT OLD.started_at OR NEW.finished_at IS NOT OLD.finished_at OR NEW.next_attempt_at IS NOT OLD.next_attempt_at OR NEW.updated_at IS NOT OLD.updated_at OR NEW.source_message_id IS NOT OLD.source_message_id OR NEW.dedup_key IS NOT OLD.dedup_key OR NEW.source_message_rowid IS NOT OLD.source_message_rowid OR NEW.cache_read_tokens < OLD.cache_read_tokens OR NEW.cache_write_tokens < OLD.cache_write_tokens OR NEW.input_tokens < OLD.input_tokens OR NEW.output_tokens < OLD.output_tokens OR NEW.total_tokens < OLD.total_tokens OR (NEW.input_tokens IS OLD.input_tokens AND NEW.output_tokens IS OLD.output_tokens AND NEW.cache_read_tokens IS OLD.cache_read_tokens AND NEW.cache_write_tokens IS OLD.cache_write_tokens AND NEW.total_tokens IS OLD.total_tokens) OR NEW.input_tokens <> COALESCE((SELECT sum(a.input_tokens) FROM assistant_brain_attempt a WHERE a.task_id=OLD.id AND a.status<>'running'),0) OR NEW.output_tokens <> COALESCE((SELECT sum(a.output_tokens) FROM assistant_brain_attempt a WHERE a.task_id=OLD.id AND a.status<>'running'),0) OR NEW.cache_read_tokens <> COALESCE((SELECT sum(a.cache_read_tokens) FROM assistant_brain_attempt a WHERE a.task_id=OLD.id AND a.status<>'running'),0) OR NEW.cache_write_tokens <> COALESCE((SELECT sum(a.cache_write_tokens) FROM assistant_brain_attempt a WHERE a.task_id=OLD.id AND a.status<>'running'),0) OR NEW.total_tokens <> COALESCE((SELECT sum(a.total_tokens) FROM assistant_brain_attempt a WHERE a.task_id=OLD.id AND a.status<>'running'),0))
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_terminal_task_status_immutable');
END;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_task_identity_immutable` BEFORE UPDATE OF id, brain_id, sequence, brief, context, queued_at, source_message_id, dedup_key, source_message_rowid ON assistant_brain_task
WHEN OLD.status NOT IN ('completed', 'failed', 'cancelled') AND (NEW.id IS NOT OLD.id OR NEW.brain_id IS NOT OLD.brain_id OR NEW.sequence IS NOT OLD.sequence OR NEW.brief IS NOT OLD.brief OR NEW.context IS NOT OLD.context OR NEW.queued_at IS NOT OLD.queued_at OR NEW.source_message_id IS NOT OLD.source_message_id OR NEW.dedup_key IS NOT OLD.dedup_key OR NEW.source_message_rowid IS NOT OLD.source_message_rowid)
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_task_identity_immutable');
END;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_task_model_snapshot_immutable` BEFORE UPDATE OF model, effort ON assistant_brain_task
WHEN OLD.status NOT IN ('completed', 'failed', 'cancelled') AND ((OLD.model IS NOT NULL AND NEW.model IS NOT OLD.model) OR (OLD.effort IS NOT NULL AND NEW.effort IS NOT OLD.effort))
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_task_model_snapshot_immutable');
END;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_result_identity_immutable` BEFORE UPDATE OF id, brain_id, task_id, attempt_id, sequence, created_at, legacy_delivery ON assistant_brain_result
WHEN NEW.id IS NOT OLD.id OR NEW.brain_id IS NOT OLD.brain_id OR NEW.task_id IS NOT OLD.task_id OR NEW.attempt_id IS NOT OLD.attempt_id OR NEW.sequence IS NOT OLD.sequence OR NEW.created_at IS NOT OLD.created_at OR NEW.legacy_delivery IS NOT OLD.legacy_delivery
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_result_identity_immutable');
END;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_event_payload_json_guard_insert` BEFORE INSERT ON assistant_brain_event
WHEN CASE
  WHEN json_valid(NEW.payload) AND json_type(NEW.payload) = 'object' THEN (
    (SELECT count(*) FROM json_each(NEW.payload))
      <> (SELECT count(DISTINCT key) FROM json_each(NEW.payload))
    OR (
      json_extract(NEW.payload, '$.kind') = 'task_queued'
      AND EXISTS (SELECT 1 FROM json_each(NEW.payload) WHERE key NOT IN ('kind', 'taskId', 'taskSequence', 'model', 'effort'))
    )
    OR (
      json_extract(NEW.payload, '$.kind') = 'task_started'
      AND EXISTS (SELECT 1 FROM json_each(NEW.payload) WHERE key NOT IN ('kind', 'taskId', 'attemptNumber'))
    )
    OR (
      json_extract(NEW.payload, '$.kind') = 'task_steered'
      AND EXISTS (SELECT 1 FROM json_each(NEW.payload) WHERE key NOT IN ('kind', 'taskId', 'steerId', 'steerSequence'))
    )
    OR (
      json_extract(NEW.payload, '$.kind') = 'attempt_failed'
      AND EXISTS (SELECT 1 FROM json_each(NEW.payload) WHERE key NOT IN ('kind', 'taskId', 'attemptNumber', 'errorCode', 'transient', 'nextAttemptAt'))
    )
    OR (
      json_extract(NEW.payload, '$.kind') = 'task_completed'
      AND EXISTS (SELECT 1 FROM json_each(NEW.payload) WHERE key NOT IN ('kind', 'taskId', 'attemptNumber', 'resultId', 'resultKind', 'resultSequence'))
    )
    OR (
      json_extract(NEW.payload, '$.kind') = 'task_failed'
      AND EXISTS (SELECT 1 FROM json_each(NEW.payload) WHERE key NOT IN ('kind', 'taskId', 'attemptCount', 'errorCode', 'errorMessage'))
    )
    OR (
      json_extract(NEW.payload, '$.kind') = 'task_cancelled'
      AND EXISTS (SELECT 1 FROM json_each(NEW.payload) WHERE key NOT IN ('kind', 'taskId', 'cancelReason'))
    )
    OR (
      json_extract(NEW.payload, '$.kind') IN ('result_delivered', 'result_acknowledged')
      AND EXISTS (SELECT 1 FROM json_each(NEW.payload) WHERE key NOT IN ('kind', 'taskId', 'resultId', 'resultSequence'))
    )
    OR (
      json_extract(NEW.payload, '$.kind') = 'result_superseded'
      AND EXISTS (SELECT 1 FROM json_each(NEW.payload) WHERE key NOT IN ('kind', 'taskId', 'resultId', 'resultSequence', 'reason'))
    )
  )
  ELSE 0
END
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_event_payload_keys_invalid');
END;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_event_payload_json_guard_update` BEFORE UPDATE OF payload ON assistant_brain_event
WHEN CASE
  WHEN json_valid(NEW.payload) AND json_type(NEW.payload) = 'object' THEN (
    (SELECT count(*) FROM json_each(NEW.payload))
      <> (SELECT count(DISTINCT key) FROM json_each(NEW.payload))
    OR (
      json_extract(NEW.payload, '$.kind') = 'task_queued'
      AND EXISTS (SELECT 1 FROM json_each(NEW.payload) WHERE key NOT IN ('kind', 'taskId', 'taskSequence', 'model', 'effort'))
    )
    OR (
      json_extract(NEW.payload, '$.kind') = 'task_started'
      AND EXISTS (SELECT 1 FROM json_each(NEW.payload) WHERE key NOT IN ('kind', 'taskId', 'attemptNumber'))
    )
    OR (
      json_extract(NEW.payload, '$.kind') = 'task_steered'
      AND EXISTS (SELECT 1 FROM json_each(NEW.payload) WHERE key NOT IN ('kind', 'taskId', 'steerId', 'steerSequence'))
    )
    OR (
      json_extract(NEW.payload, '$.kind') = 'attempt_failed'
      AND EXISTS (SELECT 1 FROM json_each(NEW.payload) WHERE key NOT IN ('kind', 'taskId', 'attemptNumber', 'errorCode', 'transient', 'nextAttemptAt'))
    )
    OR (
      json_extract(NEW.payload, '$.kind') = 'task_completed'
      AND EXISTS (SELECT 1 FROM json_each(NEW.payload) WHERE key NOT IN ('kind', 'taskId', 'attemptNumber', 'resultId', 'resultKind', 'resultSequence'))
    )
    OR (
      json_extract(NEW.payload, '$.kind') = 'task_failed'
      AND EXISTS (SELECT 1 FROM json_each(NEW.payload) WHERE key NOT IN ('kind', 'taskId', 'attemptCount', 'errorCode', 'errorMessage'))
    )
    OR (
      json_extract(NEW.payload, '$.kind') = 'task_cancelled'
      AND EXISTS (SELECT 1 FROM json_each(NEW.payload) WHERE key NOT IN ('kind', 'taskId', 'cancelReason'))
    )
    OR (
      json_extract(NEW.payload, '$.kind') IN ('result_delivered', 'result_acknowledged')
      AND EXISTS (SELECT 1 FROM json_each(NEW.payload) WHERE key NOT IN ('kind', 'taskId', 'resultId', 'resultSequence'))
    )
    OR (
      json_extract(NEW.payload, '$.kind') = 'result_superseded'
      AND EXISTS (SELECT 1 FROM json_each(NEW.payload) WHERE key NOT IN ('kind', 'taskId', 'resultId', 'resultSequence', 'reason'))
    )
  )
  ELSE 0
END
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_event_payload_keys_invalid');
END;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_event_identity_immutable` BEFORE UPDATE OF id, brain_id, task_id, sequence, at ON assistant_brain_event
WHEN NEW.id IS NOT OLD.id OR NEW.brain_id IS NOT OLD.brain_id OR NEW.task_id IS NOT OLD.task_id OR NEW.sequence IS NOT OLD.sequence OR NEW.at IS NOT OLD.at
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_event_identity_immutable');
END;--> statement-breakpoint
CREATE TRIGGER `assistant_proposal_operation_immutable` BEFORE UPDATE ON assistant_proposal
WHEN NEW.id IS NOT OLD.id OR NEW.assistant_chat_id IS NOT OLD.assistant_chat_id OR NEW.source_run_id IS NOT OLD.source_run_id OR NEW.source_brain_task_id IS NOT OLD.source_brain_task_id OR NEW.source_brain_attempt_id IS NOT OLD.source_brain_attempt_id OR NEW.human_id IS NOT OLD.human_id OR NEW.target IS NOT OLD.target OR NEW.target_project_id IS NOT OLD.target_project_id OR NEW.target_chat_id IS NOT OLD.target_chat_id OR NEW.agent_profile_id IS NOT OLD.agent_profile_id OR NEW.instance_id IS NOT OLD.instance_id OR NEW.body IS NOT OLD.body OR NEW.operation_hash IS NOT OLD.operation_hash OR NEW.version IS NOT OLD.version OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at IS NOT OLD.expires_at
BEGIN SELECT RAISE(ABORT, 'assistant operation is immutable'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_confirmation_immutable` BEFORE UPDATE ON assistant_proposal WHEN OLD.confirmed_at IS NOT NULL AND (NEW.confirmed_at IS NOT OLD.confirmed_at OR NEW.confirmed_by IS NOT OLD.confirmed_by OR NEW.work_message_id IS NOT OLD.work_message_id) BEGIN SELECT RAISE(ABORT, 'assistant confirmation is immutable'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_confirmation_human` BEFORE UPDATE ON assistant_proposal WHEN NEW.status = 'submitted' AND (NEW.confirmed_by IS NOT NEW.human_id OR NEW.confirmed_at IS NULL OR NEW.work_message_id IS NULL) BEGIN SELECT RAISE(ABORT, 'assistant confirmation requires Human receipt'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_event_fact_immutable` BEFORE UPDATE ON assistant_event WHEN NEW.id IS NOT OLD.id OR NEW.assistant_chat_id IS NOT OLD.assistant_chat_id OR NEW.event_key IS NOT OLD.event_key OR NEW.fact IS NOT OLD.fact OR NEW.created_at IS NOT OLD.created_at OR NEW.delivery_mode IS NOT OLD.delivery_mode BEGIN SELECT RAISE(ABORT, 'assistant fact is immutable'); END;--> statement-breakpoint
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
WHEN OLD.status IN ('succeeded', 'failed', 'cancelled') AND (NEW.id IS NOT OLD.id OR NEW.task_id IS NOT OLD.task_id OR NEW.attempt_number IS NOT OLD.attempt_number OR NEW.status IS NOT OLD.status OR NEW.model IS NOT OLD.model OR NEW.effort IS NOT OLD.effort OR NEW.consumed_steer_sequence IS NOT OLD.consumed_steer_sequence OR NEW.dispatched_steer_sequence IS NOT OLD.dispatched_steer_sequence OR NEW.applied_steer_sequence IS NOT OLD.applied_steer_sequence OR NEW.executor_id IS NOT OLD.executor_id OR NEW.executor_heartbeat_at IS NOT OLD.executor_heartbeat_at OR NEW.submitted_kind IS NOT OLD.submitted_kind OR NEW.submitted_text IS NOT OLD.submitted_text OR NEW.submitted_steer_sequence IS NOT OLD.submitted_steer_sequence OR NEW.submitted_at IS NOT OLD.submitted_at OR NEW.error_code IS NOT OLD.error_code OR NEW.error_message IS NOT OLD.error_message OR NEW.started_at IS NOT OLD.started_at OR NEW.finished_at IS NOT OLD.finished_at OR NEW.phase IS NOT OLD.phase OR NEW.cache_read_tokens < OLD.cache_read_tokens OR NEW.cache_write_tokens < OLD.cache_write_tokens OR NEW.input_tokens < OLD.input_tokens OR NEW.output_tokens < OLD.output_tokens OR NEW.total_tokens < OLD.total_tokens OR (NEW.input_tokens IS OLD.input_tokens AND NEW.output_tokens IS OLD.output_tokens AND NEW.cache_read_tokens IS OLD.cache_read_tokens AND NEW.cache_write_tokens IS OLD.cache_write_tokens AND NEW.total_tokens IS OLD.total_tokens) OR NEW.input_tokens <> COALESCE((SELECT sum(r.input_tokens) FROM assistant_brain_usage_receipt r WHERE r.attempt_id=OLD.id),0) OR NEW.output_tokens <> COALESCE((SELECT sum(r.output_tokens) FROM assistant_brain_usage_receipt r WHERE r.attempt_id=OLD.id),0) OR NEW.cache_read_tokens <> COALESCE((SELECT sum(r.cache_read_tokens) FROM assistant_brain_usage_receipt r WHERE r.attempt_id=OLD.id),0) OR NEW.cache_write_tokens <> COALESCE((SELECT sum(r.cache_write_tokens) FROM assistant_brain_usage_receipt r WHERE r.attempt_id=OLD.id),0) OR NEW.total_tokens <> COALESCE((SELECT sum(r.total_tokens) FROM assistant_brain_usage_receipt r WHERE r.attempt_id=OLD.id),0))
BEGIN SELECT RAISE(ABORT, 'assistant_brain_terminal_attempt_immutable'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_attempt_identity_immutable` BEFORE UPDATE OF id, task_id, attempt_number, model, effort, started_at, phase ON assistant_brain_attempt
WHEN OLD.status = 'running' AND (NEW.id IS NOT OLD.id OR NEW.task_id IS NOT OLD.task_id OR NEW.attempt_number IS NOT OLD.attempt_number OR NEW.model IS NOT OLD.model OR NEW.effort IS NOT OLD.effort OR NEW.started_at IS NOT OLD.started_at OR NEW.phase IS NOT OLD.phase)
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
  OR (NEW.status = 'failed' AND NEW.phase = 'preflight'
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
WHEN NEW.id IS NOT OLD.id OR NEW.task_id IS NOT OLD.task_id OR NEW.sequence IS NOT OLD.sequence OR NEW.body IS NOT OLD.body OR NEW.created_at IS NOT OLD.created_at OR NEW.source_message_id IS NOT OLD.source_message_id
  OR NOT (
    (NEW.delivered_at IS OLD.delivered_at AND NEW.delivered_attempt_id IS OLD.delivered_attempt_id)
    OR (OLD.delivered_at IS NULL AND NEW.delivered_at IS NOT NULL AND EXISTS (
      SELECT 1 FROM assistant_brain_attempt a
      WHERE a.id = NEW.delivered_attempt_id AND a.task_id = NEW.task_id AND a.status = 'running'
    ))
    OR (NEW.delivered_at IS NULL AND NEW.delivered_attempt_id IS NULL AND EXISTS (SELECT 1 FROM assistant_brain_task t WHERE t.id = OLD.task_id AND t.status = 'running'))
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
--> statement-breakpoint
CREATE TRIGGER assistant_brain_task_source_guard BEFORE INSERT ON assistant_brain_task
WHEN NEW.source_message_id IS NOT NULL AND (NOT EXISTS (SELECT 1 FROM message m JOIN assistant_brain b ON b.assistant_chat_id=m.chat_id JOIN chat c ON c.id=m.chat_id WHERE m.id=NEW.source_message_id AND b.id=NEW.brain_id AND m.sender_kind='human' AND m.sender_id=c.created_by) OR NEW.source_message_rowid <> (SELECT rowid FROM message WHERE id=NEW.source_message_id))
BEGIN SELECT RAISE(ABORT, 'assistant_brain_task_source_guard'); END;
--> statement-breakpoint
CREATE TRIGGER assistant_brain_steer_source_guard BEFORE INSERT ON assistant_brain_steer
WHEN NEW.source_message_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM message m JOIN assistant_brain b ON b.assistant_chat_id=m.chat_id JOIN chat c ON c.id=m.chat_id WHERE m.id=NEW.source_message_id AND b.id=(SELECT brain_id FROM assistant_brain_task WHERE id=NEW.task_id) AND m.sender_kind='human' AND m.sender_id=c.created_by)
BEGIN SELECT RAISE(ABORT, 'assistant_brain_steer_source_guard'); END;
--> statement-breakpoint
CREATE TRIGGER assistant_brain_human_intent_source_guard BEFORE INSERT ON assistant_brain_human_intent
WHEN (NEW.brain_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM message m JOIN assistant_brain b ON b.assistant_chat_id=m.chat_id JOIN chat c ON c.id=m.chat_id WHERE m.id=NEW.source_message_id AND b.id=NEW.brain_id AND m.sender_kind='human' AND m.sender_id=c.created_by)) OR NOT EXISTS (SELECT 1 FROM message m JOIN chat c ON c.id=m.chat_id WHERE m.id=NEW.source_message_id AND m.sender_kind='human' AND m.sender_id=c.created_by AND c.kind='dm')
BEGIN SELECT RAISE(ABORT, 'assistant_brain_human_intent_source_guard'); END;
--> statement-breakpoint
CREATE TRIGGER assistant_brain_human_intent_immutable BEFORE UPDATE ON assistant_brain_human_intent
WHEN 1
BEGIN SELECT RAISE(ABORT, 'assistant_brain_human_intent_immutable'); END;
--> statement-breakpoint
CREATE TRIGGER assistant_brain_result_binding_insert BEFORE INSERT ON assistant_brain_result
WHEN NEW.legacy_delivery <> 0 OR (NEW.delivered_message_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM assistant_brain b JOIN message m ON m.chat_id=b.assistant_chat_id AND m.sender_id=b.agent_profile_id WHERE b.id=NEW.brain_id AND m.id=NEW.delivered_message_id AND m.sender_kind='agent')) OR (NEW.delivery_claim_run_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM assistant_brain b JOIN agent_run r ON r.chat_id=b.assistant_chat_id JOIN agent_instance i ON i.id=r.instance_id WHERE b.id=NEW.brain_id AND r.id=NEW.delivery_claim_run_id AND i.agent_profile_id=b.agent_profile_id))
BEGIN SELECT RAISE(ABORT, 'assistant_brain_result_binding_insert'); END;
--> statement-breakpoint
CREATE TRIGGER assistant_brain_result_binding_update BEFORE UPDATE ON assistant_brain_result
WHEN (NEW.delivered_message_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM assistant_brain b JOIN message m ON m.chat_id=b.assistant_chat_id AND m.sender_id=b.agent_profile_id WHERE b.id=NEW.brain_id AND m.id=NEW.delivered_message_id AND m.sender_kind='agent')) OR (NEW.delivery_claim_run_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM assistant_brain b JOIN agent_run r ON r.chat_id=b.assistant_chat_id JOIN agent_instance i ON i.id=r.instance_id WHERE b.id=NEW.brain_id AND r.id=NEW.delivery_claim_run_id AND i.agent_profile_id=b.agent_profile_id)) OR (OLD.delivered_message_id IS NOT NULL AND (NEW.delivered_message_id IS NOT OLD.delivered_message_id OR NEW.delivered_at IS NOT OLD.delivered_at)) OR (OLD.acknowledged_at IS NOT NULL AND NEW.acknowledged_at IS NOT OLD.acknowledged_at) OR (OLD.superseded_at IS NOT NULL AND (NEW.superseded_at IS NOT OLD.superseded_at OR NEW.superseded_reason IS NOT OLD.superseded_reason)) OR (OLD.delivery_claim_run_id IS NOT NULL AND NEW.delivery_claim_run_id IS OLD.delivery_claim_run_id AND NEW.claimed_at IS NOT OLD.claimed_at) OR (OLD.delivery_status IN ('acknowledged','superseded') AND NEW.delivery_status IS NOT OLD.delivery_status) OR (OLD.delivery_status='delivered' AND NEW.delivery_status NOT IN ('delivered','acknowledged')) OR (NEW.delivery_claim_run_id IS NOT OLD.delivery_claim_run_id AND OLD.delivery_claim_run_id IS NOT NULL AND NEW.delivery_claim_run_id IS NOT NULL AND EXISTS (SELECT 1 FROM agent_run WHERE id=OLD.delivery_claim_run_id AND status IN ('queued','running'))) OR (NEW.delivery_claim_run_id IS NOT NULL AND NEW.delivery_claim_run_id IS NOT OLD.delivery_claim_run_id AND NOT EXISTS (SELECT 1 FROM agent_run WHERE id=NEW.delivery_claim_run_id AND status='running'))
BEGIN SELECT RAISE(ABORT, 'assistant_brain_result_binding_update'); END;
--> statement-breakpoint
CREATE TRIGGER assistant_brain_wake_task_guard BEFORE INSERT ON assistant_brain_wake
WHEN NOT EXISTS (SELECT 1 FROM assistant_brain_task WHERE id=NEW.task_id AND status IN ('completed','failed'))
BEGIN SELECT RAISE(ABORT, 'assistant_brain_wake_task_guard'); END;
--> statement-breakpoint
CREATE TRIGGER assistant_brain_wake_identity_guard BEFORE UPDATE ON assistant_brain_wake
WHEN NEW.task_id IS NOT OLD.task_id OR NEW.created_at IS NOT OLD.created_at OR NEW.attempts < OLD.attempts OR (OLD.state IN ('consumed','stopped','retained','exhausted') AND NEW.state IS NOT OLD.state)
BEGIN SELECT RAISE(ABORT, 'assistant_brain_wake_identity_guard'); END;
--> statement-breakpoint
CREATE TRIGGER assistant_brain_usage_receipt_immutable BEFORE UPDATE ON assistant_brain_usage_receipt
WHEN 1
BEGIN SELECT RAISE(ABORT, 'assistant_brain_usage_receipt_immutable'); END;--> statement-breakpoint
CREATE TRIGGER assistant_brain_usage_receipt_execution_guard BEFORE INSERT ON assistant_brain_usage_receipt WHEN NOT EXISTS (SELECT 1 FROM assistant_brain_attempt WHERE id=NEW.attempt_id AND phase='execution') BEGIN SELECT RAISE(ABORT, 'assistant_brain_usage_receipt_execution_guard'); END;
--> statement-breakpoint
PRAGMA foreign_keys=ON;
