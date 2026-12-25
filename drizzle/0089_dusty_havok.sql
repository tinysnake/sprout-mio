CREATE TABLE `agent_session_generation` (
	`id` text PRIMARY KEY NOT NULL,
	`instance_id` text NOT NULL,
	`side` text NOT NULL,
	`chat_id` text NOT NULL,
	`project_id` text NOT NULL,
	`session_id` text NOT NULL,
	`generation` integer NOT NULL,
	`previous_session_id` text,
	`session_file` text,
	`started_at` integer NOT NULL,
	`last_reply_ended_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`instance_id`) REFERENCES `agent_instance`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`chat_id`) REFERENCES `chat`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "agent_session_generation_side_check" CHECK("side" in ('working', 'chat')),
	CONSTRAINT "agent_session_generation_text_check" CHECK(length(trim("agent_session_generation"."session_id")) > 0
        and ("agent_session_generation"."previous_session_id" is null or (length(trim("agent_session_generation"."previous_session_id")) > 0 and "agent_session_generation"."previous_session_id" <> "agent_session_generation"."session_id"))
        and ("agent_session_generation"."session_file" is null or length(trim("agent_session_generation"."session_file")) > 0)),
	CONSTRAINT "agent_session_generation_number_check" CHECK(typeof("agent_session_generation"."generation") = 'integer' and "agent_session_generation"."generation" >= 1),
	CONSTRAINT "agent_session_generation_time_check" CHECK(typeof("agent_session_generation"."started_at") = 'integer'
        and ("agent_session_generation"."last_reply_ended_at" is null or (typeof("agent_session_generation"."last_reply_ended_at") = 'integer' and "agent_session_generation"."last_reply_ended_at" >= "agent_session_generation"."started_at"))
        and typeof("agent_session_generation"."created_at") = 'integer' and typeof("agent_session_generation"."updated_at") = 'integer')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_session_generation_session_unique` ON `agent_session_generation` (`instance_id`,`side`,`session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `agent_session_generation_number_unique` ON `agent_session_generation` (`instance_id`,`side`,`generation`);--> statement-breakpoint
CREATE INDEX `agent_session_generation_recent_idx` ON `agent_session_generation` (`instance_id`,`side`,`generation`);--> statement-breakpoint
CREATE TABLE `session_summary` (
	`id` text PRIMARY KEY NOT NULL,
	`instance_id` text NOT NULL,
	`side` text NOT NULL,
	`chat_id` text NOT NULL,
	`project_id` text NOT NULL,
	`session_id` text NOT NULL,
	`reply_run_id` text NOT NULL,
	`generation` integer NOT NULL,
	`previous_session_id` text,
	`provider` text,
	`model` text,
	`status` text NOT NULL,
	`reply_ended_at` integer NOT NULL,
	`dispatched_at` integer NOT NULL,
	`requested_at` integer,
	`original_input_tokens` integer NOT NULL,
	`expected_reusable_tokens` integer NOT NULL,
	`request_input_tokens` integer,
	`output_tokens` integer,
	`cache_read_tokens` integer,
	`cache_write_tokens` integer,
	`total_tokens` integer,
	`reasoning_tokens` integer,
	`cost_input` real,
	`cost_output` real,
	`cost_cache_read` real,
	`cost_cache_write` real,
	`cost_total` real,
	`cost_total_from_provider` integer,
	`cost_source` text DEFAULT 'unknown' NOT NULL,
	`reusable_anomaly` integer,
	`coverage_entry_id` text,
	`coverage_line` integer,
	`coverage_at` integer,
	`detailed_summary` text,
	`brief_summary` text,
	`detailed_tokens` integer,
	`brief_tokens` integer,
	`relation_previous_session_id` text,
	`relation_score` integer,
	`error_code` text,
	`error_message` text,
	`wake_at` integer,
	`switch_decision` text,
	`first_business_run_id` text,
	`first_business_turn_index` integer,
	`first_business_request_index` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`instance_id`) REFERENCES `agent_instance`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`chat_id`) REFERENCES `chat`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`reply_run_id`) REFERENCES `agent_run`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`first_business_run_id`,`first_business_turn_index`,`first_business_request_index`) REFERENCES `pi_request_usage`(`run_id`,`turn_index`,`request_index`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "session_summary_side_check" CHECK("side" in ('working', 'chat')),
	CONSTRAINT "session_summary_status_check" CHECK("session_summary"."status" in ('dispatched', 'completed', 'failed')),
	CONSTRAINT "session_summary_text_check" CHECK(length(trim("session_summary"."session_id")) > 0
        and ("session_summary"."provider" is null or length(trim("session_summary"."provider")) > 0)
        and ("session_summary"."model" is null or length(trim("session_summary"."model")) > 0)
        and ("session_summary"."previous_session_id" is null or length(trim("session_summary"."previous_session_id")) > 0)
        and ("session_summary"."switch_decision" is null or length(trim("session_summary"."switch_decision")) > 0)),
	CONSTRAINT "session_summary_generation_check" CHECK(typeof("session_summary"."generation") = 'integer' and "session_summary"."generation" >= 1),
	CONSTRAINT "session_summary_time_check" CHECK(typeof("session_summary"."reply_ended_at") = 'integer'
        and typeof("session_summary"."dispatched_at") = 'integer' and "session_summary"."dispatched_at" >= "session_summary"."reply_ended_at"
        and ("session_summary"."requested_at" is null or (typeof("session_summary"."requested_at") = 'integer' and "session_summary"."requested_at" >= "session_summary"."dispatched_at"))
        and typeof("session_summary"."created_at") = 'integer' and typeof("session_summary"."updated_at") = 'integer'),
	CONSTRAINT "session_summary_token_budget_check" CHECK(typeof("session_summary"."original_input_tokens") = 'integer' and "session_summary"."original_input_tokens" >= 0
        and typeof("session_summary"."expected_reusable_tokens") = 'integer' and "session_summary"."expected_reusable_tokens" >= 0
        and "session_summary"."expected_reusable_tokens" <= "session_summary"."original_input_tokens"),
	CONSTRAINT "session_summary_request_tokens_check" CHECK(((
        "session_summary"."request_input_tokens" is null and "session_summary"."output_tokens" is null
        and "session_summary"."cache_read_tokens" is null and "session_summary"."cache_write_tokens" is null
        and "session_summary"."total_tokens" is null and "session_summary"."reasoning_tokens" is null
      ) or (
        typeof("session_summary"."request_input_tokens") = 'integer' and "session_summary"."request_input_tokens" >= 0
        and typeof("session_summary"."output_tokens") = 'integer' and "session_summary"."output_tokens" >= 0
        and typeof("session_summary"."cache_read_tokens") = 'integer' and "session_summary"."cache_read_tokens" >= 0
        and typeof("session_summary"."cache_write_tokens") = 'integer' and "session_summary"."cache_write_tokens" >= 0
        and typeof("session_summary"."total_tokens") = 'integer' and "session_summary"."total_tokens" >= 0
        and ("session_summary"."reasoning_tokens" is null or (typeof("session_summary"."reasoning_tokens") = 'integer' and "session_summary"."reasoning_tokens" >= 0))
      ))),
	CONSTRAINT "session_summary_cost_components_check" CHECK(((
        "session_summary"."cost_input" is null and "session_summary"."cost_output" is null
        and "session_summary"."cost_cache_read" is null and "session_summary"."cost_cache_write" is null
      ) or (
        typeof("session_summary"."cost_input") in ('real', 'integer') and "session_summary"."cost_input" >= 0
        and typeof("session_summary"."cost_output") in ('real', 'integer') and "session_summary"."cost_output" >= 0
        and typeof("session_summary"."cost_cache_read") in ('real', 'integer') and "session_summary"."cost_cache_read" >= 0
        and typeof("session_summary"."cost_cache_write") in ('real', 'integer') and "session_summary"."cost_cache_write" >= 0
      ))),
	CONSTRAINT "session_summary_cost_source_check" CHECK((
        ("session_summary"."cost_source" = 'unknown'
          and "session_summary"."cost_input" is null and "session_summary"."cost_output" is null
          and "session_summary"."cost_cache_read" is null and "session_summary"."cost_cache_write" is null
          and "session_summary"."cost_total" is null and "session_summary"."cost_total_from_provider" is null)
        or ("session_summary"."cost_source" = 'provider'
          and "session_summary"."cost_total_from_provider" is not null and "session_summary"."cost_total_from_provider" = 1
          and "session_summary"."cost_total" is not null
          and typeof("session_summary"."cost_total") in ('real', 'integer') and "session_summary"."cost_total" >= 0)
        or ("session_summary"."cost_source" = 'catalog'
          and "session_summary"."cost_total_from_provider" is not null and "session_summary"."cost_total_from_provider" = 0
          and "session_summary"."cost_total" is not null
          and typeof("session_summary"."cost_total") in ('real', 'integer') and "session_summary"."cost_total" >= 0
          and "session_summary"."cost_input" is not null and "session_summary"."cost_output" is not null
          and "session_summary"."cost_cache_read" is not null and "session_summary"."cost_cache_write" is not null)
      )),
	CONSTRAINT "session_summary_cost_flag_check" CHECK("session_summary"."cost_total_from_provider" is null or "session_summary"."cost_total_from_provider" in (0, 1)),
	CONSTRAINT "session_summary_anomaly_check" CHECK("session_summary"."reusable_anomaly" is null or "session_summary"."reusable_anomaly" in (0, 1)),
	CONSTRAINT "session_summary_coverage_check" CHECK((
        ("session_summary"."coverage_entry_id" is null and "session_summary"."coverage_line" is null and "session_summary"."coverage_at" is null)
        or ("session_summary"."coverage_entry_id" is not null and length(trim("session_summary"."coverage_entry_id")) > 0
          and ("session_summary"."coverage_line" is null or (typeof("session_summary"."coverage_line") = 'integer' and "session_summary"."coverage_line" > 0))
          and ("session_summary"."coverage_at" is null or (typeof("session_summary"."coverage_at") = 'integer' and "session_summary"."coverage_at" >= 0)))
      )),
	CONSTRAINT "session_summary_content_check" CHECK((
        ("session_summary"."status" = 'completed'
          and "session_summary"."detailed_summary" is not null and length(trim("session_summary"."detailed_summary")) > 0
          and "session_summary"."brief_summary" is not null and length(trim("session_summary"."brief_summary")) > 0
          and typeof("session_summary"."detailed_tokens") = 'integer' and "session_summary"."detailed_tokens" between 1 and 3000
          and typeof("session_summary"."brief_tokens") = 'integer' and "session_summary"."brief_tokens" between 1 and 1000
          and "session_summary"."coverage_entry_id" is not null
          and (
            ("session_summary"."previous_session_id" is null and "session_summary"."relation_previous_session_id" is null and "session_summary"."relation_score" is null)
            or ("session_summary"."previous_session_id" is not null
              and "session_summary"."relation_previous_session_id" = "session_summary"."previous_session_id"
              and "session_summary"."relation_score" is not null
              and typeof("session_summary"."relation_score") = 'integer'
              and "session_summary"."relation_score" between 0 and 100)
          )
          and "session_summary"."error_code" is null and "session_summary"."error_message" is null)
        or ("session_summary"."status" <> 'completed'
          and "session_summary"."detailed_summary" is null and "session_summary"."brief_summary" is null
          and "session_summary"."detailed_tokens" is null and "session_summary"."brief_tokens" is null
          and "session_summary"."relation_previous_session_id" is null and "session_summary"."relation_score" is null)
      )),
	CONSTRAINT "session_summary_error_check" CHECK((
        ("session_summary"."status" = 'failed'
          and "session_summary"."error_code" is not null and length(trim("session_summary"."error_code")) > 0
          and "session_summary"."error_message" is not null and length(trim("session_summary"."error_message")) > 0)
        or ("session_summary"."status" <> 'failed' and "session_summary"."error_code" is null and "session_summary"."error_message" is null)
      )),
	CONSTRAINT "session_summary_first_business_check" CHECK((
        ("session_summary"."first_business_run_id" is null and "session_summary"."first_business_turn_index" is null and "session_summary"."first_business_request_index" is null)
        or ("session_summary"."first_business_run_id" is not null
          and typeof("session_summary"."first_business_turn_index") = 'integer' and "session_summary"."first_business_turn_index" >= 1
          and typeof("session_summary"."first_business_request_index") = 'integer' and "session_summary"."first_business_request_index" >= 1)
      ))
);
--> statement-breakpoint
CREATE INDEX `session_summary_instance_reply_idx` ON `session_summary` (`instance_id`,`reply_ended_at`);--> statement-breakpoint
CREATE INDEX `session_summary_session_status_idx` ON `session_summary` (`session_id`,`status`);--> statement-breakpoint
CREATE INDEX `session_summary_reply_run_idx` ON `session_summary` (`reply_run_id`);--> statement-breakpoint
CREATE TABLE `session_summary_schedule` (
	`instance_id` text NOT NULL,
	`side` text NOT NULL,
	`chat_id` text NOT NULL,
	`project_id` text NOT NULL,
	`session_id` text NOT NULL,
	`reply_run_id` text NOT NULL,
	`reply_ended_at` integer NOT NULL,
	`due_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`cache_valid_until` integer NOT NULL,
	`state` text NOT NULL,
	`input_tokens` integer,
	`reason` text,
	`summary_id` text,
	`dispatched_at` integer,
	`next_attempt_at` integer,
	`unsent_failures` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`instance_id`, `side`),
	FOREIGN KEY (`instance_id`) REFERENCES `agent_instance`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`chat_id`) REFERENCES `chat`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`reply_run_id`) REFERENCES `agent_run`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`summary_id`) REFERENCES `session_summary`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "session_summary_schedule_side_check" CHECK("side" in ('working', 'chat')),
	CONSTRAINT "session_summary_schedule_state_check" CHECK("session_summary_schedule"."state" in ('scheduled', 'dispatched', 'completed', 'failed', 'skipped', 'canceled')),
	CONSTRAINT "session_summary_schedule_text_check" CHECK(length(trim("session_summary_schedule"."session_id")) > 0
        and ("session_summary_schedule"."reason" is null or length(trim("session_summary_schedule"."reason")) > 0)
        and ("session_summary_schedule"."input_tokens" is null or (typeof("session_summary_schedule"."input_tokens") = 'integer' and "session_summary_schedule"."input_tokens" >= 0))),
	CONSTRAINT "session_summary_schedule_window_check" CHECK(typeof("session_summary_schedule"."reply_ended_at") = 'integer'
        and typeof("session_summary_schedule"."due_at") = 'integer' and "session_summary_schedule"."due_at" = "session_summary_schedule"."reply_ended_at" + 1500000
        and typeof("session_summary_schedule"."expires_at") = 'integer' and "session_summary_schedule"."expires_at" = "session_summary_schedule"."reply_ended_at" + 1680000
        and typeof("session_summary_schedule"."cache_valid_until") = 'integer' and "session_summary_schedule"."cache_valid_until" >= "session_summary_schedule"."reply_ended_at"),
	CONSTRAINT "session_summary_schedule_attempt_check" CHECK(typeof("session_summary_schedule"."unsent_failures") = 'integer' and "session_summary_schedule"."unsent_failures" >= 0
        and ("session_summary_schedule"."next_attempt_at" is null or (typeof("session_summary_schedule"."next_attempt_at") = 'integer' and "session_summary_schedule"."next_attempt_at" >= "session_summary_schedule"."due_at"))
        and ("session_summary_schedule"."dispatched_at" is null or (typeof("session_summary_schedule"."dispatched_at") = 'integer' and "session_summary_schedule"."dispatched_at" >= "session_summary_schedule"."reply_ended_at"))),
	CONSTRAINT "session_summary_schedule_state_fields_check" CHECK((
        ("session_summary_schedule"."state" = 'scheduled'
          and "session_summary_schedule"."input_tokens" is not null and "session_summary_schedule"."input_tokens" >= 100000
          and "session_summary_schedule"."next_attempt_at" is not null
          and "session_summary_schedule"."summary_id" is null and "session_summary_schedule"."dispatched_at" is null)
        or ("session_summary_schedule"."state" = 'dispatched'
          and "session_summary_schedule"."summary_id" is not null and "session_summary_schedule"."dispatched_at" is not null
          and "session_summary_schedule"."next_attempt_at" is null)
        or ("session_summary_schedule"."state" in ('completed', 'failed')
          and "session_summary_schedule"."summary_id" is not null and "session_summary_schedule"."dispatched_at" is not null
          and "session_summary_schedule"."next_attempt_at" is null)
        or ("session_summary_schedule"."state" in ('skipped', 'canceled')
          and "session_summary_schedule"."summary_id" is null and "session_summary_schedule"."dispatched_at" is null
          and "session_summary_schedule"."next_attempt_at" is null)
      ))
);
--> statement-breakpoint
CREATE INDEX `session_summary_schedule_state_due_idx` ON `session_summary_schedule` (`state`,`next_attempt_at`);--> statement-breakpoint
CREATE INDEX `session_summary_schedule_chat_idx` ON `session_summary_schedule` (`chat_id`);