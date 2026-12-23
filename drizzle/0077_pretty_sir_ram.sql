-- Provisional assistant brain migration: CHECK constraints mirror schema.ts and SQLite triggers
-- enforce cross-row guards. Final integration owner regenerates this migration and keeps guards.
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
	`consumed_steer_sequence` integer DEFAULT 0 NOT NULL,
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
	CONSTRAINT "assistant_brain_attempt_consumed_steer_sequence_check" CHECK(typeof("assistant_brain_attempt"."consumed_steer_sequence") = 'integer' and "assistant_brain_attempt"."consumed_steer_sequence" >= 0),
	CONSTRAINT "assistant_brain_attempt_model_check" CHECK("assistant_brain_attempt"."model" is not null and length(trim("assistant_brain_attempt"."model", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200 and "assistant_brain_attempt"."effort" is not null and length(trim("assistant_brain_attempt"."effort", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200),
	CONSTRAINT "assistant_brain_attempt_usage_check" CHECK(typeof("assistant_brain_attempt"."input_tokens") = 'integer' and "assistant_brain_attempt"."input_tokens" >= 0 and typeof("assistant_brain_attempt"."output_tokens") = 'integer' and "assistant_brain_attempt"."output_tokens" >= 0 and typeof("assistant_brain_attempt"."cache_read_tokens") = 'integer' and "assistant_brain_attempt"."cache_read_tokens" >= 0 and typeof("assistant_brain_attempt"."cache_write_tokens") = 'integer' and "assistant_brain_attempt"."cache_write_tokens" >= 0 and typeof("assistant_brain_attempt"."total_tokens") = 'integer' and "assistant_brain_attempt"."total_tokens" >= 0),
	CONSTRAINT "assistant_brain_attempt_error_check" CHECK(("assistant_brain_attempt"."error_code" is null or length(trim("assistant_brain_attempt"."error_code", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100) and ("assistant_brain_attempt"."error_message" is null or length(trim("assistant_brain_attempt"."error_message", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 4000)),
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
CREATE UNIQUE INDEX `assistant_brain_attempt_running_task_unique` ON `assistant_brain_attempt` (`task_id`) WHERE "assistant_brain_attempt"."status" = 'running';--> statement-breakpoint
CREATE TABLE `assistant_brain_event` (
	`id` text PRIMARY KEY NOT NULL,
	`brain_id` text NOT NULL,
	`task_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`at` integer NOT NULL,
	`payload` text NOT NULL,
	FOREIGN KEY (`brain_id`) REFERENCES `assistant_brain`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`,`brain_id`) REFERENCES `assistant_brain_task`(`id`,`brain_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistant_brain_event_sequence_check" CHECK(typeof("assistant_brain_event"."sequence") = 'integer' and "assistant_brain_event"."sequence" >= 1),
	CONSTRAINT "assistant_brain_event_payload_check" CHECK(json_valid("assistant_brain_event"."payload")
        and json_type("assistant_brain_event"."payload") IS 'object'
        and json_type("assistant_brain_event"."payload", '$.kind') IS 'text'
        and json_extract("assistant_brain_event"."payload", '$.kind') in ('task_queued', 'task_started', 'task_steered', 'attempt_failed', 'task_completed', 'task_failed', 'task_cancelled', 'result_delivered', 'result_acknowledged', 'result_superseded')
        and json_type("assistant_brain_event"."payload", '$.taskId') IS 'text'
        and json_extract("assistant_brain_event"."payload", '$.taskId') = "assistant_brain_event"."task_id"
        and (
          (
            json_extract("assistant_brain_event"."payload", '$.kind') = 'task_queued'
            and json_type("assistant_brain_event"."payload", '$.taskSequence') IS 'integer'
            and json_extract("assistant_brain_event"."payload", '$.taskSequence') >= 1
            and (
              json_type("assistant_brain_event"."payload", '$.model') IS 'null'
              or (
                json_type("assistant_brain_event"."payload", '$.model') IS 'text'
                and length(trim(json_extract("assistant_brain_event"."payload", '$.model'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200
              )
            )
            and (
              json_type("assistant_brain_event"."payload", '$.effort') IS 'null'
              or (
                json_type("assistant_brain_event"."payload", '$.effort') IS 'text'
                and length(trim(json_extract("assistant_brain_event"."payload", '$.effort'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200
              )
            )
          )
          or (
            json_extract("assistant_brain_event"."payload", '$.kind') = 'task_started'
            and json_type("assistant_brain_event"."payload", '$.attemptNumber') IS 'integer'
            and json_extract("assistant_brain_event"."payload", '$.attemptNumber') between 1 and 3
          )
          or (
            json_extract("assistant_brain_event"."payload", '$.kind') = 'task_steered'
            and json_type("assistant_brain_event"."payload", '$.steerId') IS 'text'
            and length(trim(json_extract("assistant_brain_event"."payload", '$.steerId'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100
            and json_type("assistant_brain_event"."payload", '$.steerSequence') IS 'integer'
            and json_extract("assistant_brain_event"."payload", '$.steerSequence') >= 1
          )
          or (
            json_extract("assistant_brain_event"."payload", '$.kind') = 'attempt_failed'
            and json_type("assistant_brain_event"."payload", '$.attemptNumber') IS 'integer'
            and json_extract("assistant_brain_event"."payload", '$.attemptNumber') between 1 and 3
            and json_type("assistant_brain_event"."payload", '$.errorCode') IS 'text'
            and length(trim(json_extract("assistant_brain_event"."payload", '$.errorCode'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100
            and (json_type("assistant_brain_event"."payload", '$.transient') IS 'true' or json_type("assistant_brain_event"."payload", '$.transient') IS 'false')
            and (
              json_type("assistant_brain_event"."payload", '$.nextAttemptAt') IS 'null'
              or (
                json_type("assistant_brain_event"."payload", '$.nextAttemptAt') IS 'text'
                and (
                  (
                  length(json_extract("assistant_brain_event"."payload", '$.nextAttemptAt')) = 20
                  and json_extract("assistant_brain_event"."payload", '$.nextAttemptAt') GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z'
                  and substr(json_extract("assistant_brain_event"."payload", '$.nextAttemptAt'), 12, 2) between '00' and '23'
                  and substr(json_extract("assistant_brain_event"."payload", '$.nextAttemptAt'), 15, 2) between '00' and '59'
                  and substr(json_extract("assistant_brain_event"."payload", '$.nextAttemptAt'), 18, 2) between '00' and '59'
                  and strftime('%Y-%m-%dT%H:%M:%SZ', json_extract("assistant_brain_event"."payload", '$.nextAttemptAt')) is not null
                  and strftime('%Y-%m-%dT%H:%M:%SZ', json_extract("assistant_brain_event"."payload", '$.nextAttemptAt')) = json_extract("assistant_brain_event"."payload", '$.nextAttemptAt')
                )
                or (
                  length(json_extract("assistant_brain_event"."payload", '$.nextAttemptAt')) = 24
                  and json_extract("assistant_brain_event"."payload", '$.nextAttemptAt') GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
                  and substr(json_extract("assistant_brain_event"."payload", '$.nextAttemptAt'), 12, 2) between '00' and '23'
                  and substr(json_extract("assistant_brain_event"."payload", '$.nextAttemptAt'), 15, 2) between '00' and '59'
                  and substr(json_extract("assistant_brain_event"."payload", '$.nextAttemptAt'), 18, 2) between '00' and '59'
                  and strftime('%Y-%m-%dT%H:%M:%fZ', json_extract("assistant_brain_event"."payload", '$.nextAttemptAt')) is not null
                  and strftime('%Y-%m-%dT%H:%M:%fZ', json_extract("assistant_brain_event"."payload", '$.nextAttemptAt')) = json_extract("assistant_brain_event"."payload", '$.nextAttemptAt')
                )
                )
              )
            )
          )
          or (
            json_extract("assistant_brain_event"."payload", '$.kind') = 'task_completed'
            and json_type("assistant_brain_event"."payload", '$.attemptNumber') IS 'integer'
            and json_extract("assistant_brain_event"."payload", '$.attemptNumber') between 1 and 3
            and json_type("assistant_brain_event"."payload", '$.resultId') IS 'text'
            and length(trim(json_extract("assistant_brain_event"."payload", '$.resultId'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100
            and json_type("assistant_brain_event"."payload", '$.resultKind') IS 'text'
            and json_extract("assistant_brain_event"."payload", '$.resultKind') in ('message', 'question')
            and json_type("assistant_brain_event"."payload", '$.resultSequence') IS 'integer'
            and json_extract("assistant_brain_event"."payload", '$.resultSequence') >= 1
          )
          or (
            json_extract("assistant_brain_event"."payload", '$.kind') = 'task_failed'
            and json_type("assistant_brain_event"."payload", '$.attemptCount') IS 'integer'
            and json_extract("assistant_brain_event"."payload", '$.attemptCount') between 1 and 3
            and json_type("assistant_brain_event"."payload", '$.errorCode') IS 'text'
            and length(trim(json_extract("assistant_brain_event"."payload", '$.errorCode'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100
            and (
              json_type("assistant_brain_event"."payload", '$.errorMessage') IS 'null'
              or (
                json_type("assistant_brain_event"."payload", '$.errorMessage') IS 'text'
                and length(trim(json_extract("assistant_brain_event"."payload", '$.errorMessage'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 4000
              )
            )
          )
          or (
            json_extract("assistant_brain_event"."payload", '$.kind') = 'task_cancelled'
            and json_type("assistant_brain_event"."payload", '$.cancelReason') IS 'text'
            and json_extract("assistant_brain_event"."payload", '$.cancelReason') in ('user', 'assistant_removed', 'chat_archived')
          )
          or (
            json_extract("assistant_brain_event"."payload", '$.kind') in ('result_delivered', 'result_acknowledged')
            and json_type("assistant_brain_event"."payload", '$.resultId') IS 'text'
            and length(trim(json_extract("assistant_brain_event"."payload", '$.resultId'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100
            and json_type("assistant_brain_event"."payload", '$.resultSequence') IS 'integer'
            and json_extract("assistant_brain_event"."payload", '$.resultSequence') >= 1
          )
          or (
            json_extract("assistant_brain_event"."payload", '$.kind') = 'result_superseded'
            and json_type("assistant_brain_event"."payload", '$.resultId') IS 'text'
            and length(trim(json_extract("assistant_brain_event"."payload", '$.resultId'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100
            and json_type("assistant_brain_event"."payload", '$.resultSequence') IS 'integer'
            and json_extract("assistant_brain_event"."payload", '$.resultSequence') >= 1
            and json_type("assistant_brain_event"."payload", '$.reason') IS 'text'
            and length(trim(json_extract("assistant_brain_event"."payload", '$.reason'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 500
          )
        ))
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
	`consumed_steer_sequence` integer DEFAULT 0 NOT NULL,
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
	FOREIGN KEY (`answered_by_task_id`,`brain_id`) REFERENCES `assistant_brain_task`(`id`,`brain_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistant_brain_result_sequence_check" CHECK(typeof("assistant_brain_result"."sequence") = 'integer' and "assistant_brain_result"."sequence" >= 1),
	CONSTRAINT "assistant_brain_result_kind_check" CHECK("assistant_brain_result"."kind" in ('message', 'question')),
	CONSTRAINT "assistant_brain_result_consumed_steer_sequence_check" CHECK(typeof("assistant_brain_result"."consumed_steer_sequence") = 'integer' and "assistant_brain_result"."consumed_steer_sequence" >= 0),
	CONSTRAINT "assistant_brain_result_content_check" CHECK(json_valid("assistant_brain_result"."content") and json_type("assistant_brain_result"."content") IS 'object' and json_type("assistant_brain_result"."content", '$.kind') IS 'text' and json_extract("assistant_brain_result"."content", '$.kind') in ('message', 'question') and json_extract("assistant_brain_result"."content", '$.kind') = "assistant_brain_result"."kind" and json_type("assistant_brain_result"."content", '$.text') IS 'text' and length(trim(json_extract("assistant_brain_result"."content", '$.text'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 8000),
	CONSTRAINT "assistant_brain_result_answer_check" CHECK("assistant_brain_result"."answered_by_task_id" is null or ("assistant_brain_result"."kind" = 'question' and "assistant_brain_result"."answered_by_task_id" <> "assistant_brain_result"."task_id" and "assistant_brain_result"."delivery_status" <> 'superseded')),
	CONSTRAINT "assistant_brain_result_superseded_reason_check" CHECK("assistant_brain_result"."superseded_reason" is null or length(trim("assistant_brain_result"."superseded_reason", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 500),
	CONSTRAINT "assistant_brain_result_delivery_check" CHECK((
        ("assistant_brain_result"."delivery_status" = 'pending' and "assistant_brain_result"."delivered_at" is null and "assistant_brain_result"."acknowledged_at" is null and "assistant_brain_result"."superseded_at" is null and "assistant_brain_result"."superseded_reason" is null)
        or ("assistant_brain_result"."delivery_status" = 'delivered' and "assistant_brain_result"."delivered_at" is not null and "assistant_brain_result"."acknowledged_at" is null and "assistant_brain_result"."superseded_at" is null and "assistant_brain_result"."superseded_reason" is null)
        or ("assistant_brain_result"."delivery_status" = 'acknowledged' and "assistant_brain_result"."delivered_at" is not null and "assistant_brain_result"."acknowledged_at" is not null and "assistant_brain_result"."superseded_at" is null and "assistant_brain_result"."superseded_reason" is null)
        or ("assistant_brain_result"."delivery_status" = 'superseded' and "assistant_brain_result"."answered_by_task_id" is null and "assistant_brain_result"."delivered_at" is null and "assistant_brain_result"."acknowledged_at" is null and "assistant_brain_result"."superseded_at" is not null and "assistant_brain_result"."superseded_reason" is not null)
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
	CONSTRAINT "assistant_brain_steer_body_check" CHECK(length(trim("assistant_brain_steer"."body", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 8000)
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
	CONSTRAINT "assistant_brain_task_brief_check" CHECK(length(trim("assistant_brain_task"."brief", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 8000),
	CONSTRAINT "assistant_brain_task_context_check" CHECK(json_valid("assistant_brain_task"."context") and json_type("assistant_brain_task"."context") = 'array'),
	CONSTRAINT "assistant_brain_task_model_check" CHECK(("assistant_brain_task"."model" is null or length(trim("assistant_brain_task"."model", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200) and ("assistant_brain_task"."effort" is null or length(trim("assistant_brain_task"."effort", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200)),
	CONSTRAINT "assistant_brain_task_attempt_count_check" CHECK(typeof("assistant_brain_task"."attempt_count") = 'integer' and "assistant_brain_task"."attempt_count" between 0 and 3),
	CONSTRAINT "assistant_brain_task_usage_check" CHECK(typeof("assistant_brain_task"."input_tokens") = 'integer' and "assistant_brain_task"."input_tokens" >= 0 and typeof("assistant_brain_task"."output_tokens") = 'integer' and "assistant_brain_task"."output_tokens" >= 0 and typeof("assistant_brain_task"."cache_read_tokens") = 'integer' and "assistant_brain_task"."cache_read_tokens" >= 0 and typeof("assistant_brain_task"."cache_write_tokens") = 'integer' and "assistant_brain_task"."cache_write_tokens" >= 0 and typeof("assistant_brain_task"."total_tokens") = 'integer' and "assistant_brain_task"."total_tokens" >= 0),
	CONSTRAINT "assistant_brain_task_error_check" CHECK(("assistant_brain_task"."error_code" is null or length(trim("assistant_brain_task"."error_code", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100) and ("assistant_brain_task"."error_message" is null or length(trim("assistant_brain_task"."error_message", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 4000)),
	CONSTRAINT "assistant_brain_task_cancel_reason_check" CHECK("assistant_brain_task"."cancel_reason" is null or "assistant_brain_task"."cancel_reason" in ('user', 'assistant_removed', 'chat_archived')),
	CONSTRAINT "assistant_brain_task_status_check" CHECK((
        ("assistant_brain_task"."status" = 'queued' and "assistant_brain_task"."started_at" is null and "assistant_brain_task"."finished_at" is null and "assistant_brain_task"."next_attempt_at" is null and "assistant_brain_task"."cancel_reason" is null and "assistant_brain_task"."error_code" is null and "assistant_brain_task"."error_message" is null and "assistant_brain_task"."attempt_count" = 0)
        or ("assistant_brain_task"."status" = 'running' and "assistant_brain_task"."started_at" is not null and "assistant_brain_task"."finished_at" is null and "assistant_brain_task"."next_attempt_at" is null and "assistant_brain_task"."cancel_reason" is null and "assistant_brain_task"."error_code" is null and "assistant_brain_task"."error_message" is null and "assistant_brain_task"."attempt_count" between 1 and 3 and "assistant_brain_task"."model" is not null and length(trim("assistant_brain_task"."model", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200 and "assistant_brain_task"."effort" is not null and length(trim("assistant_brain_task"."effort", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200)
        or ("assistant_brain_task"."status" = 'retrying' and "assistant_brain_task"."started_at" is not null and "assistant_brain_task"."finished_at" is null and "assistant_brain_task"."next_attempt_at" is not null and "assistant_brain_task"."cancel_reason" is null and "assistant_brain_task"."error_code" is not null and "assistant_brain_task"."attempt_count" between 1 and 2 and "assistant_brain_task"."model" is not null and length(trim("assistant_brain_task"."model", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200 and "assistant_brain_task"."effort" is not null and length(trim("assistant_brain_task"."effort", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200)
        or ("assistant_brain_task"."status" = 'completed' and "assistant_brain_task"."started_at" is not null and "assistant_brain_task"."finished_at" is not null and "assistant_brain_task"."next_attempt_at" is null and "assistant_brain_task"."cancel_reason" is null and "assistant_brain_task"."error_code" is null and "assistant_brain_task"."error_message" is null and "assistant_brain_task"."attempt_count" between 1 and 3 and "assistant_brain_task"."model" is not null and length(trim("assistant_brain_task"."model", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200 and "assistant_brain_task"."effort" is not null and length(trim("assistant_brain_task"."effort", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200)
        or ("assistant_brain_task"."status" = 'failed' and "assistant_brain_task"."started_at" is not null and "assistant_brain_task"."finished_at" is not null and "assistant_brain_task"."next_attempt_at" is null and "assistant_brain_task"."cancel_reason" is null and "assistant_brain_task"."error_code" is not null and "assistant_brain_task"."attempt_count" between 1 and 3 and "assistant_brain_task"."model" is not null and length(trim("assistant_brain_task"."model", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200 and "assistant_brain_task"."effort" is not null and length(trim("assistant_brain_task"."effort", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200)
        or ("assistant_brain_task"."status" = 'cancelled' and (("assistant_brain_task"."started_at" is null and "assistant_brain_task"."attempt_count" = 0) or ("assistant_brain_task"."started_at" is not null and "assistant_brain_task"."attempt_count" between 1 and 3 and "assistant_brain_task"."model" is not null and length(trim("assistant_brain_task"."model", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200 and "assistant_brain_task"."effort" is not null and length(trim("assistant_brain_task"."effort", char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200)) and "assistant_brain_task"."finished_at" is not null and "assistant_brain_task"."next_attempt_at" is null and "assistant_brain_task"."cancel_reason" is not null and "assistant_brain_task"."error_code" is null and "assistant_brain_task"."error_message" is null)
      ))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_task_brain_sequence_unique` ON `assistant_brain_task` (`brain_id`,`sequence`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_task_id_brain_unique` ON `assistant_brain_task` (`id`,`brain_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_brain_task_active_unique` ON `assistant_brain_task` (`brain_id`) WHERE "assistant_brain_task"."status" in ('running', 'retrying');--> statement-breakpoint
CREATE INDEX `assistant_brain_task_queue_idx` ON `assistant_brain_task` (`brain_id`,`status`,`sequence`);--> statement-breakpoint
CREATE INDEX `assistant_brain_task_retry_idx` ON `assistant_brain_task` (`status`,`next_attempt_at`);--> statement-breakpoint
ALTER TABLE `agent_profile` ADD `brain_model` text;--> statement-breakpoint
ALTER TABLE `agent_profile` ADD `brain_effort` text;--> statement-breakpoint
CREATE TRIGGER `assistant_brain_terminal_task_status_immutable` BEFORE UPDATE ON assistant_brain_task
WHEN OLD.status IN ('completed', 'failed', 'cancelled')
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_terminal_task_status_immutable');
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_brain_task_identity_immutable` BEFORE UPDATE OF id, brain_id, sequence, brief, context, queued_at ON assistant_brain_task
WHEN OLD.status NOT IN ('completed', 'failed', 'cancelled') AND (NEW.id IS NOT OLD.id OR NEW.brain_id IS NOT OLD.brain_id OR NEW.sequence IS NOT OLD.sequence OR NEW.brief IS NOT OLD.brief OR NEW.context IS NOT OLD.context OR NEW.queued_at IS NOT OLD.queued_at)
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_task_identity_immutable');
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_brain_task_model_snapshot_immutable` BEFORE UPDATE OF model, effort ON assistant_brain_task
WHEN OLD.status NOT IN ('completed', 'failed', 'cancelled') AND ((OLD.model IS NOT NULL AND NEW.model IS NOT OLD.model) OR (OLD.effort IS NOT NULL AND NEW.effort IS NOT OLD.effort))
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_task_model_snapshot_immutable');
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_brain_task_started_at_immutable` BEFORE UPDATE OF started_at ON assistant_brain_task
WHEN OLD.status NOT IN ('completed', 'failed', 'cancelled') AND NOT (
  NEW.started_at IS OLD.started_at
  OR (OLD.started_at IS NULL AND NEW.started_at IS NOT NULL AND OLD.status = 'queued' AND NEW.status = 'running')
)
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_task_started_at_immutable');
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_brain_task_status_transition_guard` BEFORE UPDATE OF status ON assistant_brain_task
WHEN OLD.status NOT IN ('completed', 'failed', 'cancelled') AND NOT (
  OLD.status = NEW.status
  OR (OLD.status = 'queued' AND NEW.status IN ('running', 'cancelled'))
  OR (OLD.status = 'running' AND NEW.status IN ('retrying', 'completed', 'failed', 'cancelled'))
  OR (OLD.status = 'retrying' AND NEW.status IN ('running', 'cancelled'))
)
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_task_status_transition_invalid');
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_brain_task_attempt_count_guard` BEFORE UPDATE OF status, attempt_count ON assistant_brain_task
WHEN OLD.status NOT IN ('completed', 'failed', 'cancelled') AND NOT (
  (OLD.status = NEW.status AND NEW.attempt_count = OLD.attempt_count)
  OR (
    OLD.status = 'queued' AND NEW.status = 'running'
    AND OLD.attempt_count = 0 AND NEW.attempt_count = 1
    AND NOT EXISTS (SELECT 1 FROM assistant_brain_attempt WHERE task_id = OLD.id)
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
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_task_attempt_count_invalid');
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_brain_terminal_attempt_immutable` BEFORE UPDATE ON assistant_brain_attempt
WHEN OLD.status IN ('succeeded', 'failed', 'cancelled')
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_terminal_attempt_immutable');
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_brain_attempt_identity_immutable` BEFORE UPDATE OF id, task_id, attempt_number, model, effort, started_at ON assistant_brain_attempt
WHEN OLD.status = 'running' AND (NEW.id IS NOT OLD.id OR NEW.task_id IS NOT OLD.task_id OR NEW.attempt_number IS NOT OLD.attempt_number OR NEW.model IS NOT OLD.model OR NEW.effort IS NOT OLD.effort OR NEW.started_at IS NOT OLD.started_at)
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_attempt_identity_immutable');
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_brain_attempt_status_transition_guard` BEFORE UPDATE OF status ON assistant_brain_attempt
WHEN OLD.status = 'running' AND NOT (NEW.status IN ('running', 'succeeded', 'failed', 'cancelled'))
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_attempt_status_transition_invalid');
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_brain_attempt_insert_guard` BEFORE INSERT ON assistant_brain_attempt
WHEN NEW.status <> 'running'
  OR NEW.consumed_steer_sequence <> 0
  OR NEW.attempt_number <> (
    SELECT COALESCE(max(attempt_number), 0) + 1 FROM assistant_brain_attempt WHERE task_id = NEW.task_id
  )
  OR NOT EXISTS (
    SELECT 1 FROM assistant_brain_task t
    WHERE t.id = NEW.task_id
      AND t.status = 'running'
      AND t.attempt_count = NEW.attempt_number
      AND NEW.model = t.model
      AND NEW.effort = t.effort
  )
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_attempt_requires_running_current_task');
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_brain_attempt_succeeded_watermark_guard` BEFORE UPDATE OF status, consumed_steer_sequence ON assistant_brain_attempt
WHEN OLD.status = 'running' AND NEW.status = 'succeeded'
  AND NEW.consumed_steer_sequence <> COALESCE(
    (SELECT max(sequence) FROM assistant_brain_steer WHERE task_id = NEW.task_id), 0
  )
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_attempt_succeeded_watermark_invalid');
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_brain_attempt_watermark_bounds_guard` BEFORE UPDATE OF status, consumed_steer_sequence ON assistant_brain_attempt
WHEN OLD.status = 'running' AND NEW.status <> 'succeeded'
  AND NEW.consumed_steer_sequence > COALESCE(
    (SELECT max(sequence) FROM assistant_brain_steer WHERE task_id = NEW.task_id), 0
  )
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_attempt_consumed_watermark_out_of_range');
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_brain_steer_insert_guard` BEFORE INSERT ON assistant_brain_steer
WHEN NOT EXISTS (
  SELECT 1 FROM assistant_brain_task t
  WHERE t.id = NEW.task_id AND t.status IN ('running', 'retrying')
)
OR NEW.sequence <> COALESCE(
  (SELECT max(sequence) FROM assistant_brain_steer WHERE task_id = NEW.task_id), 0
) + 1
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_steer_requires_active_task_current_sequence');
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_brain_steer_immutable` BEFORE UPDATE ON assistant_brain_steer
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_steer_immutable');
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_brain_result_guard_insert` BEFORE INSERT ON assistant_brain_result
WHEN NOT EXISTS (
  SELECT 1 FROM assistant_brain_task t
  JOIN assistant_brain_attempt a ON a.task_id = t.id
  WHERE t.id = NEW.task_id AND t.brain_id = NEW.brain_id AND a.id = NEW.attempt_id
    AND t.status = 'completed' AND a.status = 'succeeded'
    AND a.attempt_number = t.attempt_count
    AND a.attempt_number = (
      SELECT max(attempt_number) FROM assistant_brain_attempt WHERE task_id = t.id
    )
    AND a.model = t.model AND a.effort = t.effort
    AND a.consumed_steer_sequence = NEW.consumed_steer_sequence
    AND NEW.consumed_steer_sequence = COALESCE(
      (SELECT max(sequence) FROM assistant_brain_steer WHERE task_id = t.id), 0
    )
)
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_result_requires_completed_task_succeeded_attempt');
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_brain_result_guard_update` BEFORE UPDATE ON assistant_brain_result
WHEN NOT EXISTS (
  SELECT 1 FROM assistant_brain_task t
  JOIN assistant_brain_attempt a ON a.task_id = t.id
  WHERE t.id = NEW.task_id AND t.brain_id = NEW.brain_id AND a.id = NEW.attempt_id
    AND t.status = 'completed' AND a.status = 'succeeded'
    AND a.attempt_number = t.attempt_count
    AND a.attempt_number = (
      SELECT max(attempt_number) FROM assistant_brain_attempt WHERE task_id = t.id
    )
    AND a.model = t.model AND a.effort = t.effort
    AND a.consumed_steer_sequence = NEW.consumed_steer_sequence
    AND NEW.consumed_steer_sequence = COALESCE(
      (SELECT max(sequence) FROM assistant_brain_steer WHERE task_id = t.id), 0
    )
)
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_result_requires_completed_task_succeeded_attempt');
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_brain_result_identity_immutable` BEFORE UPDATE OF id, brain_id, task_id, attempt_id, sequence, created_at ON assistant_brain_result
WHEN NEW.id IS NOT OLD.id OR NEW.brain_id IS NOT OLD.brain_id OR NEW.task_id IS NOT OLD.task_id OR NEW.attempt_id IS NOT OLD.attempt_id OR NEW.sequence IS NOT OLD.sequence OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_result_identity_immutable');
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_brain_result_content_json_guard_insert` BEFORE INSERT ON assistant_brain_result
WHEN CASE
  WHEN json_valid(NEW.content)
    AND json_type(NEW.content) = 'object'
    AND json_extract(NEW.content, '$.kind') IN ('message', 'question')
  THEN (
    (SELECT count(*) FROM json_each(NEW.content))
      <> (SELECT count(DISTINCT key) FROM json_each(NEW.content))
    OR EXISTS (
      SELECT 1 FROM json_each(NEW.content)
      WHERE key NOT IN ('kind', 'text')
    )
  )
  ELSE 0
END
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_result_content_keys_invalid');
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_brain_result_content_json_guard_update` BEFORE UPDATE OF content ON assistant_brain_result
WHEN CASE
  WHEN json_valid(NEW.content)
    AND json_type(NEW.content) = 'object'
    AND json_extract(NEW.content, '$.kind') IN ('message', 'question')
  THEN (
    (SELECT count(*) FROM json_each(NEW.content))
      <> (SELECT count(DISTINCT key) FROM json_each(NEW.content))
    OR EXISTS (
      SELECT 1 FROM json_each(NEW.content)
      WHERE key NOT IN ('kind', 'text')
    )
  )
  ELSE 0
END
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_result_content_keys_invalid');
END;
--> statement-breakpoint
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
END;
--> statement-breakpoint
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
END;
--> statement-breakpoint
CREATE TRIGGER `assistant_brain_event_identity_immutable` BEFORE UPDATE OF id, brain_id, task_id, sequence, at ON assistant_brain_event
WHEN NEW.id IS NOT OLD.id OR NEW.brain_id IS NOT OLD.brain_id OR NEW.task_id IS NOT OLD.task_id OR NEW.sequence IS NOT OLD.sequence OR NEW.at IS NOT OLD.at
BEGIN
  SELECT RAISE(ABORT, 'assistant_brain_event_identity_immutable');
END;
