PRAGMA foreign_keys=OFF;--> statement-breakpoint
DROP TRIGGER `agent_run_no_task_assistant`;--> statement-breakpoint
DROP TRIGGER `agent_run_no_task_assistant_update`;--> statement-breakpoint
DROP TRIGGER `assistant_confirmation_human`;--> statement-breakpoint
DROP TRIGGER `assistant_confirmation_immutable`;--> statement-breakpoint
DROP TRIGGER `assistant_message_no_delete`;--> statement-breakpoint
DROP TRIGGER `assistant_message_no_update`;--> statement-breakpoint
DROP TRIGGER `assistant_proposal_operation_immutable`;--> statement-breakpoint
DROP TRIGGER `lease_grant_run_instance_guard`;--> statement-breakpoint
DROP TRIGGER `lease_grant_run_instance_guard_update`;--> statement-breakpoint
DROP TRIGGER `message_assistant_no_delete`;--> statement-breakpoint
DROP TRIGGER `message_assistant_no_update`;--> statement-breakpoint
DROP TRIGGER `message_automation_no_delete`;--> statement-breakpoint
DROP TRIGGER `message_automation_no_update`;--> statement-breakpoint
DROP TRIGGER `message_task_append_guard`;--> statement-breakpoint
DROP TRIGGER `message_task_no_delete`;--> statement-breakpoint
DROP TRIGGER `message_task_no_update`;--> statement-breakpoint
DROP TRIGGER `task_event_boundary`;--> statement-breakpoint
DROP TRIGGER `task_finished_record`;--> statement-breakpoint
DROP TRIGGER `task_input_admission_guard`;--> statement-breakpoint
DROP TRIGGER `task_input_admission_guard_insert`;--> statement-breakpoint
DROP TRIGGER `turn_context_identity_insert`;--> statement-breakpoint
CREATE TABLE `assistant_work_archive` (
	`task_id` text PRIMARY KEY NOT NULL,
	`chat_id` text NOT NULL,
	`state` text NOT NULL,
	`brief` text NOT NULL,
	`steers` text NOT NULL,
	`results` text NOT NULL,
	`archived_at` integer NOT NULL,
	FOREIGN KEY (`chat_id`) REFERENCES `chat`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO assistant_work_archive(task_id, chat_id, state, brief, steers, results, archived_at)
SELECT t.id, b.assistant_chat_id, t.status, t.brief,
       (SELECT json_group_array(body) FROM (SELECT body FROM assistant_brain_steer s WHERE s.task_id=t.id ORDER BY sequence)),
       (SELECT json_group_array(content) FROM (SELECT content FROM assistant_brain_result r WHERE r.task_id=t.id ORDER BY sequence)), unixepoch()*1000
FROM assistant_brain_task t JOIN assistant_brain b ON b.id=t.brain_id;--> statement-breakpoint
DROP TABLE `assistant_brain`;--> statement-breakpoint
DROP TABLE `assistant_brain_attempt`;--> statement-breakpoint
DROP TABLE `assistant_brain_event`;--> statement-breakpoint
DROP TABLE `assistant_brain_human_intent`;--> statement-breakpoint
DROP TABLE `assistant_brain_result`;--> statement-breakpoint
DROP TABLE `assistant_brain_session`;--> statement-breakpoint
DROP TABLE `assistant_brain_steer`;--> statement-breakpoint
DROP TABLE `assistant_brain_task`;--> statement-breakpoint
DROP TABLE `assistant_brain_tool_grant`;--> statement-breakpoint
DROP TABLE `assistant_brain_usage_receipt`;--> statement-breakpoint
DROP TABLE `assistant_brain_wake`;--> statement-breakpoint
UPDATE agent_run_input
SET disposition='cancelled', cancelled_at=unixepoch(), cancel_reason='assistant_context_changed'
WHERE disposition='pending' AND admitted_at IS NULL
AND message_id IN (SELECT id FROM message WHERE sender_kind='assistant_brain_wake');--> statement-breakpoint
CREATE TABLE `__new_assistant_proposal` (
	`id` text PRIMARY KEY NOT NULL,
	`assistant_chat_id` text NOT NULL,
	`source_run_id` text,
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
	FOREIGN KEY (`human_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`target_project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`target_chat_id`) REFERENCES `chat`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`instance_id`) REFERENCES `agent_instance`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_assistant_proposal`("id", "assistant_chat_id", "source_run_id", "human_id", "target", "target_project_id", "target_chat_id", "agent_profile_id", "instance_id", "body", "operation_hash", "version", "status", "created_at", "expires_at", "confirmed_by", "confirmed_at", "work_message_id") SELECT "id", "assistant_chat_id", "source_run_id", "human_id", "target", "target_project_id", "target_chat_id", "agent_profile_id", "instance_id", "body", "operation_hash", "version", "status", "created_at", "expires_at", "confirmed_by", "confirmed_at", "work_message_id" FROM `assistant_proposal`;--> statement-breakpoint
DROP TABLE `assistant_proposal`;--> statement-breakpoint
ALTER TABLE `__new_assistant_proposal` RENAME TO `assistant_proposal`;--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_proposal_work_message_id_unique` ON `assistant_proposal` (`work_message_id`);--> statement-breakpoint
CREATE TABLE `__new_agent_run` (
	`id` text PRIMARY KEY NOT NULL,
	`side` text DEFAULT 'working' NOT NULL,
	`instance_id` text NOT NULL,
	`chat_id` text NOT NULL,
	`project_id` text NOT NULL,
	`request_id` text NOT NULL,
	`status` text NOT NULL,
	`queued_at` integer DEFAULT (unixepoch()) NOT NULL,
	`started_at` integer,
	`attention_policy_snapshot` text,
	`attention_at` integer,
	`human_required_at` integer,
	`human_notified_at` integer,
	`attention_message_id` text,
	`attention_notice_next_at` integer,
	`attention_notice_attempts` integer DEFAULT 0 NOT NULL,
	`settled_at` integer,
	`stop_reason` text,
	`error_code` text,
	`error_message` text,
	`session_id` text NOT NULL,
	`config_snapshot` text,
	`activity` text,
	`assistant_message_id` text,
	`origin_run_id` text,
	FOREIGN KEY (`instance_id`) REFERENCES `agent_instance`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`chat_id`) REFERENCES `chat`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`origin_run_id`) REFERENCES `agent_run`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`assistant_message_id`,`chat_id`) REFERENCES `message`(`id`,`chat_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "agent_run_origin_side_check" CHECK("__new_agent_run"."origin_run_id" is null or ("__new_agent_run"."side" = 'working' and "__new_agent_run"."origin_run_id" <> "__new_agent_run"."id")),
	CONSTRAINT "agent_run_side_check" CHECK("side" IN ('working', 'chat')),
	CONSTRAINT "agent_run_status_check" CHECK("__new_agent_run"."status" in ('queued', 'running', 'completed', 'failed', 'aborted', 'interrupted')),
	CONSTRAINT "agent_run_timestamps_check" CHECK((
      ("__new_agent_run"."status" = 'queued' and "__new_agent_run"."started_at" is null and "__new_agent_run"."settled_at" is null)
      or ("__new_agent_run"."status" = 'running' and "__new_agent_run"."started_at" is not null and "__new_agent_run"."settled_at" is null)
      or ("__new_agent_run"."status" in ('completed', 'failed', 'aborted', 'interrupted') and "__new_agent_run"."settled_at" is not null)
    )),
	CONSTRAINT "agent_run_completed_check" CHECK("__new_agent_run"."status" != 'completed' or (
      ("__new_agent_run"."assistant_message_id" is not null or ("__new_agent_run"."side" = 'working' and "__new_agent_run"."origin_run_id" is not null)) and "__new_agent_run"."config_snapshot" is not null
      and "__new_agent_run"."started_at" is not null and "__new_agent_run"."stop_reason" is not null and "__new_agent_run"."stop_reason" = 'stop'
      and "__new_agent_run"."error_code" is null and "__new_agent_run"."error_message" is null
    )),
	CONSTRAINT "agent_run_failed_check" CHECK("__new_agent_run"."status" != 'failed' or (
      "__new_agent_run"."error_code" is not null and "__new_agent_run"."error_message" is not null and "__new_agent_run"."error_message" != ''
    ))
);
--> statement-breakpoint
INSERT INTO `__new_agent_run`("id", "side", "instance_id", "chat_id", "project_id", "request_id", "status", "queued_at", "started_at", "attention_policy_snapshot", "attention_at", "human_required_at", "human_notified_at", "attention_message_id", "attention_notice_next_at", "attention_notice_attempts", "settled_at", "stop_reason", "error_code", "error_message", "session_id", "config_snapshot", "activity", "assistant_message_id", "origin_run_id") SELECT "id", "side", "instance_id", "chat_id", "project_id", "request_id", "status", "queued_at", "started_at", "attention_policy_snapshot", "attention_at", "human_required_at", "human_notified_at", "attention_message_id", "attention_notice_next_at", "attention_notice_attempts", "settled_at", "stop_reason", "error_code", "error_message", "session_id", "config_snapshot", "activity", "assistant_message_id", NULL FROM `agent_run`;--> statement-breakpoint
DROP TABLE `agent_run`;--> statement-breakpoint
ALTER TABLE `__new_agent_run` RENAME TO `agent_run`;--> statement-breakpoint
CREATE UNIQUE INDEX `agent_run_one_active_instance` ON `agent_run` (`instance_id`) WHERE "agent_run"."status" in ('queued', 'running');--> statement-breakpoint
CREATE INDEX `agent_run_chat_queued_idx` ON `agent_run` (`chat_id`,`queued_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `agent_run_assistant_message_unique` ON `agent_run` (`assistant_message_id`) WHERE "agent_run"."assistant_message_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX `agent_run_id_project_unique` ON `agent_run` (`id`,`project_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `agent_run_bound_identity_unique` ON `agent_run` (`id`,`instance_id`,`project_id`,`chat_id`);--> statement-breakpoint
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
	CONSTRAINT "message_sender_kind_check" CHECK("__new_message"."sender_kind" in ('human', 'agent', 'automation', 'assistant_event', 'assistant_work', 'assistant_work_input', 'delegation_event', 'system_event')),
	CONSTRAINT "message_assistant_work_input_shape_check" CHECK("__new_message"."sender_kind" <> 'assistant_work_input' or (length(trim("__new_message"."sender_id")) between 1 and 100 and "__new_message"."delegation_id" is null and "__new_message"."delegation_prompt_for_chat_id" is null)),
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
INSERT INTO `__new_message`(rowid, "id", "chat_id", "sender_kind", "sender_id", "body", "assistant_event_id", "assistant_proposal_id", "automation_trigger_id", "task_id", "task_project_id", "task_record_seq", "task_record_kind", "task_reference_message_id", "task_author_run_id", "task_assignment_revision", "task_governance_revision", "task_start_recipient_id", "delegation_id", "delegation_prompt_for_chat_id", "system_event_id", "created_at") SELECT rowid, "id", "chat_id", CASE WHEN sender_kind='assistant_brain_wake' THEN 'assistant_work_input' ELSE sender_kind END, "sender_id", "body", "assistant_event_id", "assistant_proposal_id", "automation_trigger_id", "task_id", "task_project_id", "task_record_seq", "task_record_kind", "task_reference_message_id", "task_author_run_id", "task_assignment_revision", "task_governance_revision", "task_start_recipient_id", "delegation_id", "delegation_prompt_for_chat_id", "system_event_id", "created_at" FROM `message`;--> statement-breakpoint
DROP TABLE `message`;--> statement-breakpoint
ALTER TABLE `__new_message` RENAME TO `message`;--> statement-breakpoint
CREATE INDEX `message_system_event_idx` ON `message` (`system_event_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `message_assistant_event_unique` ON `message` (`assistant_event_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `message_delegation_event_unique` ON `message` (`delegation_id`) WHERE "message"."sender_kind" = 'delegation_event';--> statement-breakpoint
CREATE UNIQUE INDEX `message_assistant_proposal_unique` ON `message` (`assistant_proposal_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `message_assistant_work_input_unique` ON `message` (`chat_id`,`sender_id`) WHERE "message"."sender_kind" = 'assistant_work_input';--> statement-breakpoint
CREATE INDEX `message_chat_created_at_idx` ON `message` (`chat_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `message_id_chat_unique` ON `message` (`id`,`chat_id`);--> statement-breakpoint
CREATE INDEX `message_delegation_prompt_idx` ON `message` (`delegation_prompt_for_chat_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `message_task_seq_unique` ON `message` (`task_id`,`task_record_seq`);--> statement-breakpoint
CREATE TRIGGER agent_run_no_task_assistant BEFORE INSERT ON agent_run WHEN NEW.assistant_message_id IS NOT NULL AND EXISTS (SELECT 1 FROM message WHERE id=NEW.assistant_message_id AND task_id IS NOT NULL) BEGIN SELECT RAISE(ABORT,'task_record_not_assistant'); END;--> statement-breakpoint
CREATE TRIGGER agent_run_no_task_assistant_update BEFORE UPDATE OF assistant_message_id ON agent_run WHEN NEW.assistant_message_id IS NOT NULL AND EXISTS (SELECT 1 FROM message WHERE id=NEW.assistant_message_id AND task_id IS NOT NULL) BEGIN SELECT RAISE(ABORT,'task_record_not_assistant'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_confirmation_human` BEFORE UPDATE ON assistant_proposal WHEN NEW.status = 'submitted' AND (NEW.confirmed_by IS NOT NEW.human_id OR NEW.confirmed_at IS NULL OR NEW.work_message_id IS NULL) BEGIN SELECT RAISE(ABORT, 'assistant confirmation requires Human receipt'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_confirmation_immutable` BEFORE UPDATE ON assistant_proposal WHEN OLD.confirmed_at IS NOT NULL AND (NEW.confirmed_at IS NOT OLD.confirmed_at OR NEW.confirmed_by IS NOT OLD.confirmed_by OR NEW.work_message_id IS NOT OLD.work_message_id) BEGIN SELECT RAISE(ABORT, 'assistant confirmation is immutable'); END;--> statement-breakpoint
CREATE TRIGGER assistant_message_no_delete BEFORE DELETE ON message WHEN OLD.sender_kind IN ('assistant_event', 'assistant_work') BEGIN SELECT RAISE(ABORT, 'assistant messages are immutable'); END;--> statement-breakpoint
CREATE TRIGGER assistant_message_no_update BEFORE UPDATE ON message WHEN OLD.sender_kind IN ('assistant_event', 'assistant_work') BEGIN SELECT RAISE(ABORT, 'assistant messages are immutable'); END;--> statement-breakpoint
CREATE TRIGGER `assistant_proposal_operation_immutable` BEFORE UPDATE ON assistant_proposal
WHEN NEW.id IS NOT OLD.id OR NEW.assistant_chat_id IS NOT OLD.assistant_chat_id OR NEW.source_run_id IS NOT OLD.source_run_id OR NEW.human_id IS NOT OLD.human_id OR NEW.target IS NOT OLD.target OR NEW.target_project_id IS NOT OLD.target_project_id OR NEW.target_chat_id IS NOT OLD.target_chat_id OR NEW.agent_profile_id IS NOT OLD.agent_profile_id OR NEW.instance_id IS NOT OLD.instance_id OR NEW.body IS NOT OLD.body OR NEW.operation_hash IS NOT OLD.operation_hash OR NEW.version IS NOT OLD.version OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at IS NOT OLD.expires_at
BEGIN SELECT RAISE(ABORT, 'assistant operation is immutable'); END;--> statement-breakpoint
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
CREATE TRIGGER message_assistant_no_delete BEFORE DELETE ON message WHEN OLD.sender_kind IN ('assistant_event','assistant_work') BEGIN SELECT RAISE(ABORT,'assistant_message_immutable'); END;--> statement-breakpoint
CREATE TRIGGER message_assistant_no_update BEFORE UPDATE ON message WHEN OLD.sender_kind IN ('assistant_event','assistant_work') OR NEW.sender_kind IN ('assistant_event','assistant_work') BEGIN SELECT RAISE(ABORT,'assistant_message_immutable'); END;--> statement-breakpoint
CREATE TRIGGER message_automation_no_delete BEFORE DELETE ON message WHEN OLD.sender_kind='automation' BEGIN SELECT RAISE(ABORT,'automation_message_immutable'); END;--> statement-breakpoint
CREATE TRIGGER message_automation_no_update BEFORE UPDATE ON message WHEN OLD.sender_kind='automation' OR NEW.sender_kind='automation' BEGIN SELECT RAISE(ABORT,'automation_message_immutable'); END;--> statement-breakpoint
CREATE TRIGGER message_task_append_guard BEFORE INSERT ON message WHEN NEW.task_id IS NOT NULL AND (NOT EXISTS (SELECT 1 FROM task t WHERE t.id=NEW.task_id AND t.project_id=NEW.task_project_id AND t.chat_id=NEW.chat_id AND ((NEW.task_record_kind IN ('start','progress') AND t.status='assigned') OR (NEW.task_record_kind='correction' AND t.status='finished' AND NEW.sender_kind='human'))) OR NEW.task_record_seq<>(SELECT coalesce(max(task_record_seq),0)+1 FROM message WHERE task_id=NEW.task_id) OR (NEW.sender_kind='agent' AND NOT EXISTS (SELECT 1 FROM agent_run r JOIN agent_instance i ON i.id=r.instance_id AND i.project_id=r.project_id AND i.chat_id=r.chat_id WHERE r.id=NEW.task_author_run_id AND r.status IN ('queued','running') AND r.project_id=NEW.task_project_id AND r.chat_id=NEW.chat_id AND i.agent_profile_id=NEW.sender_id))) BEGIN SELECT RAISE(ABORT,'task_record_invalid'); END;--> statement-breakpoint
CREATE TRIGGER message_task_no_delete BEFORE DELETE ON message WHEN OLD.task_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'task_record_immutable'); END;--> statement-breakpoint
CREATE TRIGGER message_task_no_update BEFORE UPDATE ON message WHEN OLD.task_id IS NOT NULL OR NEW.task_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'task_record_immutable'); END;--> statement-breakpoint
CREATE TRIGGER task_event_boundary BEFORE INSERT ON task_event WHEN NOT EXISTS (SELECT 1 FROM task t WHERE t.id=NEW.task_id AND t.project_id=NEW.project_id AND t.revision=NEW.seq AND t.status=NEW.to_status AND t.chat_id IS NEW.to_chat_id AND NEW.record_seq_at_event IS (SELECT max(task_record_seq) FROM message WHERE task_id=t.id)) BEGIN SELECT RAISE(ABORT,'task_event_invalid'); END;--> statement-breakpoint
CREATE TRIGGER task_finished_record BEFORE UPDATE ON task WHEN NEW.status='finished' AND NOT EXISTS (SELECT 1 FROM message WHERE task_id=NEW.id AND task_record_seq=(SELECT max(task_record_seq) FROM message WHERE task_id=NEW.id) AND task_record_kind IN ('progress','correction')) BEGIN SELECT RAISE(ABORT,'task_record_required'); END;--> statement-breakpoint
CREATE TRIGGER task_input_admission_guard BEFORE UPDATE ON agent_run_input WHEN (OLD.admitted_at IS NOT NULL AND (NEW.admitted_at IS NOT OLD.admitted_at OR NEW.message_id<>OLD.message_id)) OR (NEW.admitted_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM message WHERE id=NEW.message_id AND (task_record_kind='start' OR sender_kind IN ('automation','assistant_work','assistant_work_input')))) BEGIN SELECT RAISE(ABORT,'task_input_invalid'); END;--> statement-breakpoint
CREATE TRIGGER task_input_admission_guard_insert BEFORE INSERT ON agent_run_input WHEN NEW.admitted_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM message WHERE id=NEW.message_id AND (task_record_kind='start' OR sender_kind IN ('automation','assistant_work','assistant_work_input'))) BEGIN SELECT RAISE(ABORT,'task_input_invalid'); END;--> statement-breakpoint
CREATE TRIGGER turn_context_identity_insert BEFORE INSERT ON turn_context
WHEN NOT EXISTS (SELECT 1 FROM agent_run r WHERE r.id = NEW.run_id AND r.project_id = NEW.project_id AND r.instance_id = NEW.instance_id)
BEGIN SELECT RAISE(ABORT, 'turn_context_identity_mismatch'); END;--> statement-breakpoint
CREATE TRIGGER assistant_work_archive_readonly BEFORE UPDATE ON assistant_work_archive BEGIN SELECT RAISE(ABORT, 'assistant_work_archive_readonly'); END;--> statement-breakpoint
CREATE TRIGGER assistant_work_archive_no_delete BEFORE DELETE ON assistant_work_archive BEGIN SELECT RAISE(ABORT, 'assistant_work_archive_no_delete'); END;--> statement-breakpoint
PRAGMA foreign_keys=ON;
