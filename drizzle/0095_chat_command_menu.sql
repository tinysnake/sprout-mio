CREATE TABLE `agent_session_pointer` (
	`instance_id` text NOT NULL,
	`side` text NOT NULL,
	`chat_id` text NOT NULL,
	`project_id` text NOT NULL,
	`session_id` text NOT NULL,
	`previous_session_id` text,
	`pending_handoff` text,
	`pending_handoff_summary_id` text,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`instance_id`, `side`),
	FOREIGN KEY (`instance_id`) REFERENCES `agent_instance`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`chat_id`) REFERENCES `chat`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "agent_session_pointer_side_check" CHECK("side" in ('working', 'chat')),
	CONSTRAINT "agent_session_pointer_text_check" CHECK(length(trim("agent_session_pointer"."session_id")) > 0
        and ("agent_session_pointer"."previous_session_id" is null or (length(trim("agent_session_pointer"."previous_session_id")) > 0 and "agent_session_pointer"."previous_session_id" <> "agent_session_pointer"."session_id"))
        and ("agent_session_pointer"."pending_handoff_summary_id" is null or length(trim("agent_session_pointer"."pending_handoff_summary_id")) > 0))
);
--> statement-breakpoint
CREATE INDEX `agent_session_pointer_chat_idx` ON `agent_session_pointer` (`chat_id`);--> statement-breakpoint
CREATE TABLE `chat_command_operation` (
	`id` text PRIMARY KEY NOT NULL,
	`chat_id` text NOT NULL,
	`kind` text NOT NULL,
	`requested_by` text NOT NULL,
	`request_key` text NOT NULL,
	`state` text NOT NULL,
	`started_at` integer NOT NULL,
	`deadline_at` integer NOT NULL,
	`finished_at` integer,
	`error_code` text,
	`result_session_id` text,
	`summary_id` text,
	`payload` text,
	FOREIGN KEY (`chat_id`) REFERENCES `chat`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`requested_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`summary_id`) REFERENCES `session_summary`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "chat_command_operation_kind_check" CHECK("chat_command_operation"."kind" in ('compress', 'new_session', 'clear_history')),
	CONSTRAINT "chat_command_operation_state_check" CHECK("chat_command_operation"."state" in ('running', 'succeeded', 'failed')),
	CONSTRAINT "chat_command_operation_text_check" CHECK(length(trim("chat_command_operation"."request_key")) between 1 and 200
        and ("chat_command_operation"."finished_at" is null or typeof("chat_command_operation"."finished_at") = 'integer')
        and ("chat_command_operation"."error_code" is null or length(trim("chat_command_operation"."error_code")) > 0)
        and ("chat_command_operation"."result_session_id" is null or length(trim("chat_command_operation"."result_session_id")) > 0)),
	CONSTRAINT "chat_command_operation_timing_check" CHECK(typeof("chat_command_operation"."started_at") = 'integer' and typeof("chat_command_operation"."deadline_at") = 'integer' and "chat_command_operation"."deadline_at" > "chat_command_operation"."started_at"),
	CONSTRAINT "chat_command_operation_terminal_check" CHECK(("chat_command_operation"."state" = 'running' and "chat_command_operation"."finished_at" is null and "chat_command_operation"."error_code" is null
          and "chat_command_operation"."result_session_id" is null)
        or ("chat_command_operation"."state" = 'succeeded' and "chat_command_operation"."finished_at" is not null and "chat_command_operation"."error_code" is null)
        or ("chat_command_operation"."state" = 'failed' and "chat_command_operation"."finished_at" is not null and "chat_command_operation"."error_code" is not null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `chat_command_operation_request_unique` ON `chat_command_operation` (`chat_id`,`request_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `chat_command_operation_running_unique` ON `chat_command_operation` (`chat_id`) WHERE "chat_command_operation"."state" = 'running';--> statement-breakpoint
CREATE INDEX `chat_command_operation_chat_started_idx` ON `chat_command_operation` (`chat_id`,`started_at`);--> statement-breakpoint
ALTER TABLE `agent_run` ADD `history_revision` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `chat` ADD `history_revision` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `message` ADD `history_revision` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
INSERT OR IGNORE INTO `agent_session_pointer` (`instance_id`, `side`, `chat_id`, `project_id`, `session_id`, `previous_session_id`, `pending_handoff`, `pending_handoff_summary_id`, `updated_at`)
SELECT lr.instance_id, lr.side, lr.chat_id, lr.project_id, lr.session_id,
  (SELECT g.previous_session_id FROM `agent_session_generation` g
    WHERE g.instance_id = lr.instance_id AND g.side = lr.side AND g.session_id = lr.session_id
    ORDER BY g.generation DESC LIMIT 1),
  NULL, NULL, CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM (
  SELECT instance_id, side, chat_id, project_id, session_id,
    ROW_NUMBER() OVER (PARTITION BY instance_id, side ORDER BY rowid DESC) AS rn
  FROM `agent_run`
) lr
WHERE lr.rn = 1;--> statement-breakpoint
INSERT OR IGNORE INTO `agent_session_pointer` (`instance_id`, `side`, `chat_id`, `project_id`, `session_id`, `previous_session_id`, `pending_handoff`, `pending_handoff_summary_id`, `updated_at`)
SELECT lg.instance_id, lg.side, lg.chat_id, lg.project_id, lg.session_id, lg.previous_session_id, NULL, NULL,
  CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM (
  SELECT instance_id, side, chat_id, project_id, session_id, previous_session_id,
    ROW_NUMBER() OVER (PARTITION BY instance_id, side ORDER BY generation DESC) AS rn
  FROM `agent_session_generation`
) lg
WHERE lg.rn = 1;--> statement-breakpoint
CREATE TRIGGER `message_history_revision_insert`
AFTER INSERT ON `message`
WHEN NEW.history_revision = 0 AND NEW.task_id IS NULL AND NEW.sender_kind NOT IN ('assistant_event','assistant_work','automation')
BEGIN
  UPDATE `message` SET history_revision = COALESCE((SELECT history_revision FROM `chat` WHERE id = NEW.chat_id), 0)
  WHERE rowid = NEW.rowid;
END;--> statement-breakpoint
CREATE TRIGGER `agent_run_history_revision_insert`
AFTER INSERT ON `agent_run`
WHEN NEW.history_revision = 0
BEGIN
  UPDATE `agent_run` SET history_revision = COALESCE((SELECT history_revision FROM `chat` WHERE id = NEW.chat_id), 0)
  WHERE rowid = NEW.rowid;
END;
