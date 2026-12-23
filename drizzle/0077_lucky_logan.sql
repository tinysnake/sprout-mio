CREATE TABLE `assistant_brain` (
	`id` text PRIMARY KEY NOT NULL,
	`assistant_chat_id` text NOT NULL,
	`project_id` text NOT NULL,
	`agent_profile_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`agent_profile_id`) REFERENCES `agent_profile`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`assistant_chat_id`,`project_id`) REFERENCES `chat`(`id`,`project_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_assistant_chat_unique` ON `assistant_brain` (`assistant_chat_id`);--> statement-breakpoint
CREATE INDEX `assistant_brain_project_idx` ON `assistant_brain` (`project_id`);--> statement-breakpoint
CREATE INDEX `assistant_brain_profile_idx` ON `assistant_brain` (`agent_profile_id`);--> statement-breakpoint
CREATE TABLE `assistant_brain_attempt` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`attempt_number` integer NOT NULL,
	`status` text NOT NULL,
	`model` text,
	`effort` text,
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
	CONSTRAINT "assistant_brain_attempt_number_check" CHECK(typeof("assistant_brain_attempt"."attempt_number") = 'integer' and "assistant_brain_attempt"."attempt_number" between 1 and 3),
	CONSTRAINT "assistant_brain_attempt_model_check" CHECK(("assistant_brain_attempt"."model" is null or length(trim("assistant_brain_attempt"."model")) between 1 and 200) and ("assistant_brain_attempt"."effort" is null or length(trim("assistant_brain_attempt"."effort")) between 1 and 200)),
	CONSTRAINT "assistant_brain_attempt_usage_check" CHECK(typeof("assistant_brain_attempt"."input_tokens") = 'integer' and "assistant_brain_attempt"."input_tokens" >= 0 and typeof("assistant_brain_attempt"."output_tokens") = 'integer' and "assistant_brain_attempt"."output_tokens" >= 0 and typeof("assistant_brain_attempt"."cache_read_tokens") = 'integer' and "assistant_brain_attempt"."cache_read_tokens" >= 0 and typeof("assistant_brain_attempt"."cache_write_tokens") = 'integer' and "assistant_brain_attempt"."cache_write_tokens" >= 0 and typeof("assistant_brain_attempt"."total_tokens") = 'integer' and "assistant_brain_attempt"."total_tokens" >= 0),
	CONSTRAINT "assistant_brain_attempt_error_check" CHECK(("assistant_brain_attempt"."error_code" is null or length(trim("assistant_brain_attempt"."error_code")) between 1 and 100) and ("assistant_brain_attempt"."error_message" is null or length(trim("assistant_brain_attempt"."error_message")) between 1 and 4000)),
	CONSTRAINT "assistant_brain_attempt_status_check" CHECK((
        ("assistant_brain_attempt"."status" = 'running' and "assistant_brain_attempt"."finished_at" is null and "assistant_brain_attempt"."error_code" is null and "assistant_brain_attempt"."error_message" is null)
        or ("assistant_brain_attempt"."status" = 'succeeded' and "assistant_brain_attempt"."finished_at" is not null and "assistant_brain_attempt"."error_code" is null and "assistant_brain_attempt"."error_message" is null)
        or ("assistant_brain_attempt"."status" = 'failed' and "assistant_brain_attempt"."finished_at" is not null and "assistant_brain_attempt"."error_code" is not null)
        or ("assistant_brain_attempt"."status" = 'cancelled' and "assistant_brain_attempt"."finished_at" is not null and "assistant_brain_attempt"."error_code" is null and "assistant_brain_attempt"."error_message" is null)
      ))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_attempt_task_number_unique` ON `assistant_brain_attempt` (`task_id`,`attempt_number`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_attempt_id_task_unique` ON `assistant_brain_attempt` (`id`,`task_id`);--> statement-breakpoint
CREATE TABLE `assistant_brain_event` (
	`id` text PRIMARY KEY NOT NULL,
	`brain_id` text NOT NULL,
	`task_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`at` integer NOT NULL,
	`payload` text NOT NULL,
	FOREIGN KEY (`brain_id`) REFERENCES `assistant_brain`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `assistant_brain_task`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistant_brain_event_sequence_check" CHECK(typeof("assistant_brain_event"."sequence") = 'integer' and "assistant_brain_event"."sequence" >= 1),
	CONSTRAINT "assistant_brain_event_payload_check" CHECK(json_valid("assistant_brain_event"."payload") and json_type("assistant_brain_event"."payload") = 'object' and json_type("assistant_brain_event"."payload", '$.kind') = 'text' and json_type("assistant_brain_event"."payload", '$.taskId') = 'text' and json_extract("assistant_brain_event"."payload", '$.taskId') = "assistant_brain_event"."task_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_event_brain_sequence_unique` ON `assistant_brain_event` (`brain_id`,`sequence`);--> statement-breakpoint
CREATE INDEX `assistant_brain_event_task_idx` ON `assistant_brain_event` (`task_id`,`sequence`);--> statement-breakpoint
CREATE TABLE `assistant_brain_result` (
	`id` text PRIMARY KEY NOT NULL,
	`brain_id` text NOT NULL,
	`task_id` text NOT NULL,
	`attempt_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`kind` text NOT NULL,
	`content` text NOT NULL,
	`delivery_status` text DEFAULT 'pending' NOT NULL,
	`created_at` integer NOT NULL,
	`delivered_at` integer,
	`acknowledged_at` integer,
	`superseded_at` integer,
	`superseded_reason` text,
	`answered_by_task_id` text,
	FOREIGN KEY (`brain_id`) REFERENCES `assistant_brain`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`,`brain_id`) REFERENCES `assistant_brain_task`(`id`,`brain_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`attempt_id`,`task_id`) REFERENCES `assistant_brain_attempt`(`id`,`task_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`answered_by_task_id`,`brain_id`) REFERENCES `assistant_brain_task`(`id`,`brain_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "assistant_brain_result_sequence_check" CHECK(typeof("assistant_brain_result"."sequence") = 'integer' and "assistant_brain_result"."sequence" >= 1),
	CONSTRAINT "assistant_brain_result_content_check" CHECK(json_valid("assistant_brain_result"."content") and json_type("assistant_brain_result"."content") = 'object' and json_extract("assistant_brain_result"."content", '$.kind') = "assistant_brain_result"."kind" and json_type("assistant_brain_result"."content", '$.text') = 'text' and length(trim(json_extract("assistant_brain_result"."content", '$.text'))) between 1 and 8000),
	CONSTRAINT "assistant_brain_result_answer_check" CHECK("assistant_brain_result"."answered_by_task_id" is null or ("assistant_brain_result"."kind" = 'question' and "assistant_brain_result"."answered_by_task_id" <> "assistant_brain_result"."task_id")),
	CONSTRAINT "assistant_brain_result_superseded_reason_check" CHECK("assistant_brain_result"."superseded_reason" is null or length(trim("assistant_brain_result"."superseded_reason")) between 1 and 500),
	CONSTRAINT "assistant_brain_result_delivery_check" CHECK((
        ("assistant_brain_result"."delivery_status" = 'pending' and "assistant_brain_result"."delivered_at" is null and "assistant_brain_result"."acknowledged_at" is null and "assistant_brain_result"."superseded_at" is null and "assistant_brain_result"."superseded_reason" is null)
        or ("assistant_brain_result"."delivery_status" = 'delivered' and "assistant_brain_result"."delivered_at" is not null and "assistant_brain_result"."acknowledged_at" is null and "assistant_brain_result"."superseded_at" is null and "assistant_brain_result"."superseded_reason" is null)
        or ("assistant_brain_result"."delivery_status" = 'acknowledged' and "assistant_brain_result"."delivered_at" is not null and "assistant_brain_result"."acknowledged_at" is not null and "assistant_brain_result"."superseded_at" is null and "assistant_brain_result"."superseded_reason" is null)
        or ("assistant_brain_result"."delivery_status" = 'superseded' and "assistant_brain_result"."delivered_at" is null and "assistant_brain_result"."acknowledged_at" is null and "assistant_brain_result"."superseded_at" is not null and "assistant_brain_result"."superseded_reason" is not null)
      ))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_result_task_unique` ON `assistant_brain_result` (`task_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_result_brain_sequence_unique` ON `assistant_brain_result` (`brain_id`,`sequence`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_result_answer_task_unique` ON `assistant_brain_result` (`answered_by_task_id`);--> statement-breakpoint
CREATE INDEX `assistant_brain_result_delivery_idx` ON `assistant_brain_result` (`brain_id`,`delivery_status`,`sequence`);--> statement-breakpoint
CREATE TABLE `assistant_brain_steer` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`body` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `assistant_brain_task`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistant_brain_steer_sequence_check" CHECK(typeof("assistant_brain_steer"."sequence") = 'integer' and "assistant_brain_steer"."sequence" >= 1),
	CONSTRAINT "assistant_brain_steer_body_check" CHECK(length(trim("assistant_brain_steer"."body")) between 1 and 8000)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_steer_task_sequence_unique` ON `assistant_brain_steer` (`task_id`,`sequence`);--> statement-breakpoint
CREATE TABLE `assistant_brain_task` (
	`id` text PRIMARY KEY NOT NULL,
	`brain_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`status` text NOT NULL,
	`brief` text NOT NULL,
	`context` text NOT NULL,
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
	CONSTRAINT "assistant_brain_task_sequence_check" CHECK(typeof("assistant_brain_task"."sequence") = 'integer' and "assistant_brain_task"."sequence" >= 1),
	CONSTRAINT "assistant_brain_task_brief_check" CHECK(length(trim("assistant_brain_task"."brief")) between 1 and 8000),
	CONSTRAINT "assistant_brain_task_context_check" CHECK(json_valid("assistant_brain_task"."context") and json_type("assistant_brain_task"."context") = 'array'),
	CONSTRAINT "assistant_brain_task_model_check" CHECK(("assistant_brain_task"."model" is null or length(trim("assistant_brain_task"."model")) between 1 and 200) and ("assistant_brain_task"."effort" is null or length(trim("assistant_brain_task"."effort")) between 1 and 200)),
	CONSTRAINT "assistant_brain_task_attempt_count_check" CHECK(typeof("assistant_brain_task"."attempt_count") = 'integer' and "assistant_brain_task"."attempt_count" between 0 and 3),
	CONSTRAINT "assistant_brain_task_usage_check" CHECK(typeof("assistant_brain_task"."input_tokens") = 'integer' and "assistant_brain_task"."input_tokens" >= 0 and typeof("assistant_brain_task"."output_tokens") = 'integer' and "assistant_brain_task"."output_tokens" >= 0 and typeof("assistant_brain_task"."cache_read_tokens") = 'integer' and "assistant_brain_task"."cache_read_tokens" >= 0 and typeof("assistant_brain_task"."cache_write_tokens") = 'integer' and "assistant_brain_task"."cache_write_tokens" >= 0 and typeof("assistant_brain_task"."total_tokens") = 'integer' and "assistant_brain_task"."total_tokens" >= 0),
	CONSTRAINT "assistant_brain_task_error_check" CHECK(("assistant_brain_task"."error_code" is null or length(trim("assistant_brain_task"."error_code")) between 1 and 100) and ("assistant_brain_task"."error_message" is null or length(trim("assistant_brain_task"."error_message")) between 1 and 4000)),
	CONSTRAINT "assistant_brain_task_cancel_reason_check" CHECK("assistant_brain_task"."cancel_reason" is null or "assistant_brain_task"."cancel_reason" in ('user', 'assistant_removed', 'chat_archived')),
	CONSTRAINT "assistant_brain_task_status_check" CHECK((
        ("assistant_brain_task"."status" = 'queued' and "assistant_brain_task"."started_at" is null and "assistant_brain_task"."finished_at" is null and "assistant_brain_task"."next_attempt_at" is null and "assistant_brain_task"."cancel_reason" is null and "assistant_brain_task"."error_code" is null and "assistant_brain_task"."error_message" is null and "assistant_brain_task"."attempt_count" = 0)
        or ("assistant_brain_task"."status" = 'running' and "assistant_brain_task"."started_at" is not null and "assistant_brain_task"."finished_at" is null and "assistant_brain_task"."next_attempt_at" is null and "assistant_brain_task"."cancel_reason" is null and "assistant_brain_task"."error_code" is null and "assistant_brain_task"."error_message" is null and "assistant_brain_task"."attempt_count" between 1 and 3)
        or ("assistant_brain_task"."status" = 'retrying' and "assistant_brain_task"."started_at" is not null and "assistant_brain_task"."finished_at" is null and "assistant_brain_task"."next_attempt_at" is not null and "assistant_brain_task"."cancel_reason" is null and "assistant_brain_task"."error_code" is not null and "assistant_brain_task"."attempt_count" between 1 and 2)
        or ("assistant_brain_task"."status" = 'completed' and "assistant_brain_task"."started_at" is not null and "assistant_brain_task"."finished_at" is not null and "assistant_brain_task"."next_attempt_at" is null and "assistant_brain_task"."cancel_reason" is null and "assistant_brain_task"."error_code" is null and "assistant_brain_task"."error_message" is null and "assistant_brain_task"."attempt_count" between 1 and 3)
        or ("assistant_brain_task"."status" = 'failed' and "assistant_brain_task"."started_at" is not null and "assistant_brain_task"."finished_at" is not null and "assistant_brain_task"."next_attempt_at" is null and "assistant_brain_task"."cancel_reason" is null and "assistant_brain_task"."error_code" is not null and "assistant_brain_task"."attempt_count" between 1 and 3)
        or ("assistant_brain_task"."status" = 'cancelled' and (("assistant_brain_task"."started_at" is null and "assistant_brain_task"."attempt_count" = 0) or ("assistant_brain_task"."started_at" is not null and "assistant_brain_task"."attempt_count" between 1 and 3)) and "assistant_brain_task"."finished_at" is not null and "assistant_brain_task"."next_attempt_at" is null and "assistant_brain_task"."cancel_reason" is not null and "assistant_brain_task"."error_code" is null and "assistant_brain_task"."error_message" is null)
      ))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_task_brain_sequence_unique` ON `assistant_brain_task` (`brain_id`,`sequence`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_task_id_brain_unique` ON `assistant_brain_task` (`id`,`brain_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_task_active_unique` ON `assistant_brain_task` (`brain_id`) WHERE "assistant_brain_task"."status" in ('running', 'retrying');--> statement-breakpoint
CREATE INDEX `assistant_brain_task_queue_idx` ON `assistant_brain_task` (`brain_id`,`status`,`sequence`);--> statement-breakpoint
CREATE INDEX `assistant_brain_task_retry_idx` ON `assistant_brain_task` (`status`,`next_attempt_at`);--> statement-breakpoint
ALTER TABLE `agent_profile` ADD `brain_model` text;--> statement-breakpoint
ALTER TABLE `agent_profile` ADD `brain_effort` text;