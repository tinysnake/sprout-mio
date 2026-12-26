CREATE TABLE `pi_request_usage` (
	`run_id` text NOT NULL,
	`instance_id` text NOT NULL,
	`side` text NOT NULL,
	`session_id` text NOT NULL,
	`project_id` text NOT NULL,
	`chat_id` text NOT NULL,
	`turn_index` integer NOT NULL,
	`request_index` integer NOT NULL,
	`assistant_message_id` text,
	`provider` text NOT NULL,
	`model` text NOT NULL,
	`requested_at` integer,
	`stop_reason` text,
	`input_tokens` integer,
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
	`cost_source` text NOT NULL,
	`recorded_at` integer NOT NULL,
	PRIMARY KEY(`run_id`, `turn_index`, `request_index`),
	FOREIGN KEY (`run_id`) REFERENCES `agent_run`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`instance_id`) REFERENCES `agent_instance`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "pi_request_usage_side_check" CHECK("side" in ('working', 'chat')),
	CONSTRAINT "pi_request_usage_indices_check" CHECK(typeof("pi_request_usage"."turn_index") = 'integer' and "pi_request_usage"."turn_index" >= 1 and typeof("pi_request_usage"."request_index") = 'integer' and "pi_request_usage"."request_index" >= 1),
	CONSTRAINT "pi_request_usage_text_check" CHECK(length(trim("pi_request_usage"."session_id")) > 0 and length(trim("pi_request_usage"."provider")) > 0 and length(trim("pi_request_usage"."model")) > 0),
	CONSTRAINT "pi_request_usage_tokens_check" CHECK(((
        "pi_request_usage"."input_tokens" is null and "pi_request_usage"."output_tokens" is null and "pi_request_usage"."cache_read_tokens" is null
        and "pi_request_usage"."cache_write_tokens" is null and "pi_request_usage"."total_tokens" is null and "pi_request_usage"."reasoning_tokens" is null
      ) or (
        typeof("pi_request_usage"."input_tokens") = 'integer' and "pi_request_usage"."input_tokens" >= 0
        and typeof("pi_request_usage"."output_tokens") = 'integer' and "pi_request_usage"."output_tokens" >= 0
        and typeof("pi_request_usage"."cache_read_tokens") = 'integer' and "pi_request_usage"."cache_read_tokens" >= 0
        and typeof("pi_request_usage"."cache_write_tokens") = 'integer' and "pi_request_usage"."cache_write_tokens" >= 0
        and typeof("pi_request_usage"."total_tokens") = 'integer' and "pi_request_usage"."total_tokens" >= 0
        and ("pi_request_usage"."reasoning_tokens" is null or (typeof("pi_request_usage"."reasoning_tokens") = 'integer' and "pi_request_usage"."reasoning_tokens" >= 0))
      ))),
	CONSTRAINT "pi_request_usage_cost_components_check" CHECK(((
        "pi_request_usage"."cost_input" is null and "pi_request_usage"."cost_output" is null and "pi_request_usage"."cost_cache_read" is null and "pi_request_usage"."cost_cache_write" is null
      ) or (
        typeof("pi_request_usage"."cost_input") in ('real', 'integer') and "pi_request_usage"."cost_input" >= 0
        and typeof("pi_request_usage"."cost_output") in ('real', 'integer') and "pi_request_usage"."cost_output" >= 0
        and typeof("pi_request_usage"."cost_cache_read") in ('real', 'integer') and "pi_request_usage"."cost_cache_read" >= 0
        and typeof("pi_request_usage"."cost_cache_write") in ('real', 'integer') and "pi_request_usage"."cost_cache_write" >= 0
      ))),
	CONSTRAINT "pi_request_usage_cost_source_check" CHECK((
        ("pi_request_usage"."cost_source" = 'unknown'
          and "pi_request_usage"."cost_input" is null and "pi_request_usage"."cost_output" is null and "pi_request_usage"."cost_cache_read" is null
          and "pi_request_usage"."cost_cache_write" is null and "pi_request_usage"."cost_total" is null and "pi_request_usage"."cost_total_from_provider" is null)
        or ("pi_request_usage"."cost_source" = 'provider'
          and "pi_request_usage"."cost_total_from_provider" is not null and "pi_request_usage"."cost_total_from_provider" = 1
          and "pi_request_usage"."cost_total" is not null
          and typeof("pi_request_usage"."cost_total") in ('real', 'integer') and "pi_request_usage"."cost_total" >= 0)
        or ("pi_request_usage"."cost_source" = 'catalog'
          and "pi_request_usage"."cost_total_from_provider" is not null and "pi_request_usage"."cost_total_from_provider" = 0
          and "pi_request_usage"."cost_total" is not null
          and typeof("pi_request_usage"."cost_total") in ('real', 'integer') and "pi_request_usage"."cost_total" >= 0
          and "pi_request_usage"."cost_input" is not null and "pi_request_usage"."cost_output" is not null
          and "pi_request_usage"."cost_cache_read" is not null and "pi_request_usage"."cost_cache_write" is not null)
      )),
	CONSTRAINT "pi_request_usage_cost_flag_check" CHECK("pi_request_usage"."cost_total_from_provider" is null or "pi_request_usage"."cost_total_from_provider" in (0, 1)),
	CONSTRAINT "pi_request_usage_assistant_message_check" CHECK("pi_request_usage"."assistant_message_id" is null or length(trim("pi_request_usage"."assistant_message_id")) > 0),
	CONSTRAINT "pi_request_usage_requested_at_check" CHECK("pi_request_usage"."requested_at" is null or (typeof("pi_request_usage"."requested_at") = 'integer' and "pi_request_usage"."requested_at" >= 0))
);
--> statement-breakpoint
CREATE INDEX `pi_request_usage_instance_recorded_idx` ON `pi_request_usage` (`instance_id`,`recorded_at`);--> statement-breakpoint
CREATE INDEX `pi_request_usage_chat_recorded_idx` ON `pi_request_usage` (`chat_id`,`recorded_at`);--> statement-breakpoint
CREATE INDEX `pi_request_usage_session_idx` ON `pi_request_usage` (`session_id`);