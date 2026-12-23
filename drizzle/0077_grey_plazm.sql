DROP VIEW `chat_effective_member`;--> statement-breakpoint
CREATE TABLE `collab_delivery` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`collab_chat_id` text NOT NULL,
	`message_id` text NOT NULL,
	`target_side` text NOT NULL,
	`target_entry_chat_id` text NOT NULL,
	`target_endpoint_kind` text NOT NULL,
	`target_profile_id` text,
	`status` text NOT NULL,
	`run_id` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer,
	`last_error` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`collab_chat_id`) REFERENCES `chat`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`message_id`) REFERENCES `message`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "collab_delivery_side_check" CHECK("collab_delivery"."target_side" in ('initiator', 'target')),
	CONSTRAINT "collab_delivery_status_check" CHECK("collab_delivery"."status" in ('queued', 'delivered', 'waiting_lead', 'invalid', 'cancelled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `collab_delivery_message_side_unique` ON `collab_delivery` (`message_id`,`target_side`);--> statement-breakpoint
CREATE INDEX `collab_delivery_pending_idx` ON `collab_delivery` (`collab_chat_id`,`status`,`next_attempt_at`);--> statement-breakpoint
CREATE TABLE `collab_participant` (
	`id` text PRIMARY KEY NOT NULL,
	`collab_chat_id` text NOT NULL,
	`project_id` text NOT NULL,
	`side` text NOT NULL,
	`endpoint_kind` text NOT NULL,
	`endpoint_profile_id` text,
	`entry_chat_id` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`collab_chat_id`) REFERENCES `chat`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`entry_chat_id`) REFERENCES `chat`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "collab_participant_side_check" CHECK("collab_participant"."side" in ('initiator', 'target')),
	CONSTRAINT "collab_participant_endpoint_check" CHECK("collab_participant"."endpoint_kind" in ('agent', 'crew') and (("collab_participant"."endpoint_kind" = 'agent' and "collab_participant"."endpoint_profile_id" is not null and length(trim("collab_participant"."endpoint_profile_id")) > 0) or ("collab_participant"."endpoint_kind" = 'crew' and "collab_participant"."endpoint_profile_id" is null)))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `collab_participant_side_unique` ON `collab_participant` (`collab_chat_id`,`side`);--> statement-breakpoint
CREATE UNIQUE INDEX `collab_participant_entry_unique` ON `collab_participant` (`collab_chat_id`,`entry_chat_id`);--> statement-breakpoint
CREATE INDEX `collab_participant_entry_idx` ON `collab_participant` (`entry_chat_id`);--> statement-breakpoint
CREATE INDEX `collab_participant_profile_idx` ON `collab_participant` (`project_id`,`endpoint_profile_id`);--> statement-breakpoint
CREATE TABLE `collab_request` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`run_id` text NOT NULL,
	`request_id` text NOT NULL,
	`kind` text NOT NULL,
	`collab_chat_id` text NOT NULL,
	`message_id` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`collab_chat_id`) REFERENCES `chat`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "collab_request_kind_check" CHECK("collab_request"."kind" in ('create', 'send'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `collab_request_run_request_unique` ON `collab_request` (`run_id`,`request_id`);--> statement-breakpoint
CREATE INDEX `collab_request_collab_idx` ON `collab_request` (`collab_chat_id`);--> statement-breakpoint
CREATE TABLE `system_collab_event` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`collab_chat_id` text NOT NULL,
	`category` text NOT NULL,
	`scope_key` text NOT NULL,
	`dedupe_key` text,
	`status` text DEFAULT 'open' NOT NULL,
	`impact` text NOT NULL,
	`summary` text NOT NULL,
	`detail` text NOT NULL,
	`refs` text NOT NULL,
	`first_seen_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	`resolved_at` integer,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`collab_chat_id`) REFERENCES `chat`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "system_collab_event_category_check" CHECK("system_collab_event"."category" in ('lease_contention', 'worker_network', 'model_upstream')),
	CONSTRAINT "system_collab_event_status_check" CHECK("system_collab_event"."status" in ('open', 'acknowledged', 'resolved')),
	CONSTRAINT "system_collab_event_resolved_check" CHECK(("system_collab_event"."status" = 'resolved' and "system_collab_event"."dedupe_key" is null) or ("system_collab_event"."status" <> 'resolved' and "system_collab_event"."dedupe_key" is not null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `system_collab_event_active_unique` ON `system_collab_event` (`project_id`,`category`,`dedupe_key`);--> statement-breakpoint
CREATE INDEX `system_collab_event_project_idx` ON `system_collab_event` (`project_id`,`status`,`last_seen_at`);--> statement-breakpoint
CREATE TABLE `system_collab_wake` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`collab_chat_id` text NOT NULL,
	`event_id` text NOT NULL,
	`reason` text NOT NULL,
	`dedupe_key` text,
	`state` text DEFAULT 'pending' NOT NULL,
	`message_id` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer NOT NULL,
	`last_error` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`collab_chat_id`) REFERENCES `chat`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`event_id`) REFERENCES `system_collab_event`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`message_id`) REFERENCES `message`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "system_collab_wake_reason_check" CHECK("system_collab_wake"."reason" in ('opened', 'expanded', 'recovery_pending', 'recovery_unknown', 'lead_failed')),
	CONSTRAINT "system_collab_wake_state_check" CHECK("system_collab_wake"."state" in ('pending', 'delivered', 'waiting_lead'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `system_collab_wake_dedupe_unique` ON `system_collab_wake` (`event_id`,`dedupe_key`);--> statement-breakpoint
CREATE INDEX `system_collab_wake_pending_idx` ON `system_collab_wake` (`state`,`next_attempt_at`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_chat` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`kind` text NOT NULL,
	`collab_kind` text,
	`title` text,
	`parent_crew_chat_id` text,
	`lead_profile_id` text,
	`crew_epoch` integer DEFAULT 0 NOT NULL,
	`archived_at` integer,
	`owner_kind` text NOT NULL,
	`owner_id` text NOT NULL,
	`governance_revision` integer DEFAULT 0 NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`lead_profile_id`) REFERENCES `agent_profile`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`parent_crew_chat_id`,`project_id`) REFERENCES `chat`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "chat_kind_check" CHECK("__new_chat"."kind" in ('dm', 'crew', 'delegation', 'thread', 'collab')),
	CONSTRAINT "chat_collab_kind_check" CHECK(("__new_chat"."kind" = 'collab' and "__new_chat"."collab_kind" is not null) or ("__new_chat"."kind" <> 'collab' and "__new_chat"."collab_kind" is null)),
	CONSTRAINT "chat_collab_owner_check" CHECK("__new_chat"."kind" <> 'collab' or ("__new_chat"."owner_kind" = 'human' and "__new_chat"."owner_id" = "__new_chat"."created_by")),
	CONSTRAINT "chat_title_check" CHECK("__new_chat"."title" is null or length(trim("__new_chat"."title")) between 1 and 80),
	CONSTRAINT "chat_owner_kind_check" CHECK("__new_chat"."owner_kind" in ('human', 'agent')),
	CONSTRAINT "chat_owner_id_check" CHECK(length(trim("__new_chat"."owner_id")) > 0),
	CONSTRAINT "chat_governance_revision_check" CHECK(typeof("__new_chat"."governance_revision") = 'integer' and "__new_chat"."governance_revision" >= 0),
	CONSTRAINT "chat_dm_owner_check" CHECK("__new_chat"."kind" <> 'dm' or ("__new_chat"."owner_kind" = 'human' and "__new_chat"."owner_id" = "__new_chat"."created_by")),
	CONSTRAINT "chat_crew_owner_check" CHECK("__new_chat"."kind" <> 'crew' or ("__new_chat"."owner_kind" = 'human' and "__new_chat"."owner_id" = "__new_chat"."created_by")),
	CONSTRAINT "chat_crew_epoch_check" CHECK(typeof("__new_chat"."crew_epoch") = 'integer' and "__new_chat"."crew_epoch" >= 0),
	CONSTRAINT "chat_crew_lead_check" CHECK("__new_chat"."kind" <> 'crew' or "__new_chat"."lead_profile_id" is null or length(trim("__new_chat"."lead_profile_id")) > 0),
	CONSTRAINT "chat_delegation_parent_check" CHECK(("__new_chat"."kind" = 'delegation' and "__new_chat"."parent_crew_chat_id" is not null) or ("__new_chat"."kind" <> 'delegation' and "__new_chat"."parent_crew_chat_id" is null)),
	CONSTRAINT "chat_delegation_owner_check" CHECK("__new_chat"."kind" <> 'delegation' or ("__new_chat"."owner_kind" = 'human' and "__new_chat"."owner_id" = "__new_chat"."created_by")),
	CONSTRAINT "chat_lead_scope_check" CHECK("__new_chat"."kind" = 'crew' or "__new_chat"."lead_profile_id" is null)
);
--> statement-breakpoint
INSERT INTO `__new_chat`("id", "project_id", "kind", "collab_kind", "title", "parent_crew_chat_id", "lead_profile_id", "crew_epoch", "archived_at", "owner_kind", "owner_id", "governance_revision", "created_by", "created_at", "updated_at") SELECT "id", "project_id", "kind", NULL, "title", "parent_crew_chat_id", "lead_profile_id", "crew_epoch", "archived_at", "owner_kind", "owner_id", "governance_revision", "created_by", "created_at", "updated_at" FROM `chat`;--> statement-breakpoint
DROP TABLE `chat`;--> statement-breakpoint
ALTER TABLE `__new_chat` RENAME TO `chat`;--> statement-breakpoint
CREATE TRIGGER `chat_kind_immutable` BEFORE UPDATE OF kind, project_id, id, created_by ON chat
WHEN NEW.kind <> OLD.kind OR NEW.project_id <> OLD.project_id OR
     NEW.id <> OLD.id OR NEW.created_by <> OLD.created_by
BEGIN
  SELECT RAISE(ABORT, 'chat_identity_immutable');
END;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `chat_id_project_unique` ON `chat` (`id`,`project_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `chat_project_system_collab_unique` ON `chat` (`project_id`) WHERE "chat"."kind" = 'collab' and "chat"."collab_kind" = 'system';--> statement-breakpoint
CREATE INDEX `chat_project_updated_idx` ON `chat` (`project_id`,`updated_at`,`id`);--> statement-breakpoint
CREATE INDEX `chat_project_owner_idx` ON `chat` (`project_id`,`owner_kind`,`owner_id`);--> statement-breakpoint
CREATE TABLE `__new_delegation` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`parent_crew_chat_id` text NOT NULL,
	`child_chat_id` text NOT NULL,
	`dispatch_lead_profile_id` text NOT NULL,
	`crew_epoch` integer NOT NULL,
	`worker_profile_id` text NOT NULL,
	`worker_instance_id` text,
	`request_summary` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`attempt` integer DEFAULT 1 NOT NULL,
	`result_revision` integer DEFAULT 0 NOT NULL,
	`client_request_id` text NOT NULL,
	`terminal_summary` text,
	`terminal_reason` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	`started_at` integer,
	`settled_at` integer,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`dispatch_lead_profile_id`) REFERENCES `agent_profile`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`worker_profile_id`) REFERENCES `agent_profile`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`worker_instance_id`) REFERENCES `agent_instance`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`parent_crew_chat_id`,`project_id`) REFERENCES `chat`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`child_chat_id`,`project_id`) REFERENCES `chat`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "delegation_status_check" CHECK("__new_delegation"."status" in ('queued', 'running', 'blocked', 'completed', 'failed', 'canceling', 'canceled')),
	CONSTRAINT "delegation_attempt_check" CHECK("__new_delegation"."attempt" >= 1),
	CONSTRAINT "delegation_revision_check" CHECK("__new_delegation"."result_revision" >= 0),
	CONSTRAINT "delegation_terminal_check" CHECK(("__new_delegation"."status" in ('queued', 'running', 'blocked', 'canceling') and "__new_delegation"."settled_at" is null and "__new_delegation"."terminal_reason" is null) or ("__new_delegation"."status" in ('completed', 'failed', 'canceled') and "__new_delegation"."settled_at" is not null and "__new_delegation"."terminal_reason" is not null))
);
--> statement-breakpoint
INSERT INTO `__new_delegation`("id", "project_id", "parent_crew_chat_id", "child_chat_id", "dispatch_lead_profile_id", "crew_epoch", "worker_profile_id", "worker_instance_id", "request_summary", "status", "attempt", "result_revision", "client_request_id", "terminal_summary", "terminal_reason", "created_at", "updated_at", "started_at", "settled_at") SELECT "id", "project_id", "parent_crew_chat_id", "child_chat_id", "dispatch_lead_profile_id", "crew_epoch", "worker_profile_id", "worker_instance_id", "request_summary", "status", "attempt", "result_revision", "client_request_id", "terminal_summary", "terminal_reason", "created_at", "updated_at", "started_at", "settled_at" FROM `delegation`;--> statement-breakpoint
DROP TABLE `delegation`;--> statement-breakpoint
ALTER TABLE `__new_delegation` RENAME TO `delegation`;--> statement-breakpoint
CREATE UNIQUE INDEX `delegation_child_chat_unique` ON `delegation` (`child_chat_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `delegation_crew_request_unique` ON `delegation` (`parent_crew_chat_id`,`client_request_id`);--> statement-breakpoint
CREATE INDEX `delegation_crew_status_idx` ON `delegation` (`parent_crew_chat_id`,`status`,`created_at`);--> statement-breakpoint
DROP TRIGGER IF EXISTS `agent_run_input_assistant_context_valid`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `agent_run_no_task_assistant`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `agent_run_no_task_assistant_update`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `assistant_confirmation_human`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `assistant_confirmation_immutable`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `assistant_message_no_delete`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `assistant_message_no_update`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `message_assistant_no_delete`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `message_assistant_no_update`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `message_automation_no_delete`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `message_automation_no_update`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `message_task_append_guard`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `message_task_no_delete`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `message_task_no_update`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `task_event_boundary`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `task_finished_record`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `task_input_admission_guard`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `task_input_admission_guard_insert`;--> statement-breakpoint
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
	CONSTRAINT "message_sender_kind_check" CHECK("__new_message"."sender_kind" in ('human', 'agent', 'automation', 'assistant_event', 'assistant_work', 'delegation_event', 'system_event')),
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
INSERT INTO `__new_message`("id", "chat_id", "sender_kind", "sender_id", "body", "assistant_event_id", "assistant_proposal_id", "automation_trigger_id", "task_id", "task_project_id", "task_record_seq", "task_record_kind", "task_reference_message_id", "task_author_run_id", "task_assignment_revision", "task_governance_revision", "task_start_recipient_id", "delegation_id", "delegation_prompt_for_chat_id", "system_event_id", "created_at") SELECT "id", "chat_id", "sender_kind", "sender_id", "body", "assistant_event_id", "assistant_proposal_id", "automation_trigger_id", "task_id", "task_project_id", "task_record_seq", "task_record_kind", "task_reference_message_id", "task_author_run_id", "task_assignment_revision", "task_governance_revision", "task_start_recipient_id", "delegation_id", "delegation_prompt_for_chat_id", NULL, "created_at" FROM `message`;--> statement-breakpoint
DROP TABLE `message`;--> statement-breakpoint
ALTER TABLE `__new_message` RENAME TO `message`;--> statement-breakpoint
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
CREATE TRIGGER assistant_confirmation_human BEFORE UPDATE ON assistant_proposal WHEN NEW.status = 'submitted' AND (NEW.confirmed_by IS NOT NEW.human_id OR NEW.confirmed_at IS NULL OR NEW.work_message_id IS NULL) BEGIN SELECT RAISE(ABORT, 'assistant confirmation requires Human receipt'); END;--> statement-breakpoint
CREATE TRIGGER assistant_confirmation_immutable BEFORE UPDATE ON assistant_proposal WHEN OLD.confirmed_at IS NOT NULL AND (NEW.confirmed_at IS NOT OLD.confirmed_at OR NEW.confirmed_by IS NOT OLD.confirmed_by OR NEW.work_message_id IS NOT OLD.work_message_id) BEGIN SELECT RAISE(ABORT, 'assistant confirmation is immutable'); END;--> statement-breakpoint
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
CREATE INDEX `message_system_event_idx` ON `message` (`system_event_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `message_assistant_event_unique` ON `message` (`assistant_event_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `message_delegation_event_unique` ON `message` (`delegation_id`) WHERE "message"."sender_kind" = 'delegation_event';--> statement-breakpoint
CREATE UNIQUE INDEX `message_assistant_proposal_unique` ON `message` (`assistant_proposal_id`);--> statement-breakpoint
CREATE INDEX `message_chat_created_at_idx` ON `message` (`chat_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `message_id_chat_unique` ON `message` (`id`,`chat_id`);--> statement-breakpoint
CREATE INDEX `message_delegation_prompt_idx` ON `message` (`delegation_prompt_for_chat_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `message_task_seq_unique` ON `message` (`task_id`,`task_record_seq`);--> statement-breakpoint
ALTER TABLE `project` ADD `lead_profile_id` text;
--> statement-breakpoint
UPDATE `project` SET `lead_profile_id` = (SELECT pm.`agent_profile_id` FROM `project_member` pm JOIN `agent_profile` ap ON ap.`id` = pm.`agent_profile_id` WHERE pm.`project_id` = `project`.`id` AND ap.`purpose` = 'worker' ORDER BY pm.`added_at` ASC, pm.`agent_profile_id` ASC LIMIT 1) WHERE `lead_profile_id` IS NULL AND EXISTS (SELECT 1 FROM `project_member` pm JOIN `agent_profile` ap ON ap.`id` = pm.`agent_profile_id` WHERE pm.`project_id` = `project`.`id` AND ap.`purpose` = 'worker');--> statement-breakpoint
CREATE VIEW `chat_effective_member` AS
WITH RECURSIVE chat_root(chat_id, crew_id) AS (
    SELECT id, id FROM chat WHERE kind = 'crew'
    UNION ALL
    SELECT c.id, r.crew_id
    FROM chat c
    JOIN chat_root r ON c.parent_crew_chat_id = r.chat_id
    WHERE c.kind = 'delegation'
  ),
  delegation_parent_lead(child_chat_id, parent_chat_id, parent_lead_profile_id) AS (
    SELECT d.child_chat_id, d.parent_crew_chat_id,
      CASE
        WHEN p.kind = 'crew' THEN p.lead_profile_id
        WHEN p.kind = 'delegation' THEN (
          SELECT pd.worker_profile_id FROM delegation pd WHERE pd.child_chat_id = p.id
        )
        ELSE NULL
      END
    FROM delegation d
    JOIN chat p ON p.id = d.parent_crew_chat_id
  )
  SELECT
    c.id AS chat_id,
    c.project_id,
    cm.member_kind,
    cm.member_id,
    cm.added_at,
    'chat_member' AS source
  FROM chat c
  JOIN chat_member cm ON cm.chat_id = c.id
  WHERE c.kind IN ('dm', 'crew', 'thread') AND (
    cm.member_kind = 'human' OR c.kind = 'dm' OR EXISTS (
      SELECT 1 FROM project_member pm
      WHERE pm.project_id = c.project_id AND pm.agent_profile_id = cm.member_id
    )
  )
  UNION ALL
  SELECT c.id, c.project_id, cm.member_kind, cm.member_id, cm.added_at, 'delegation'
  FROM chat c
  JOIN chat_root r ON r.chat_id = c.id
  JOIN chat_member cm ON cm.chat_id = r.crew_id AND cm.member_kind = 'human'
  WHERE c.kind = 'delegation'
    AND EXISTS (SELECT 1 FROM delegation d WHERE d.child_chat_id = c.id)
  UNION ALL
  SELECT c.id, c.project_id, 'agent', l.parent_lead_profile_id, d.created_at, 'delegation'
  FROM chat c
  JOIN delegation d ON d.child_chat_id = c.id
  JOIN delegation_parent_lead l ON l.child_chat_id = c.id
  WHERE c.kind = 'delegation' AND l.parent_lead_profile_id IS NOT NULL
  UNION ALL
  SELECT c.id, c.project_id, 'agent', d.worker_profile_id, d.created_at, 'delegation'
  FROM chat c
  JOIN delegation d ON d.child_chat_id = c.id
  WHERE c.kind = 'delegation'
  UNION ALL
  SELECT c.id, c.project_id, 'human', cm.member_id, cm.added_at, 'delegation'
  FROM chat c
  JOIN chat p ON p.id = c.parent_crew_chat_id
  JOIN chat_member cm ON cm.chat_id = p.id AND cm.member_kind = 'human'
  WHERE c.kind = 'delegation'
    AND NOT EXISTS (SELECT 1 FROM delegation d WHERE d.child_chat_id = c.id)
  UNION ALL
  SELECT c.id, c.project_id, 'agent',
    CASE
      WHEN p.kind = 'crew' THEN p.lead_profile_id
      WHEN p.kind = 'delegation' THEN (
        SELECT pd.worker_profile_id FROM delegation pd WHERE pd.child_chat_id = p.id
      )
      ELSE NULL
    END,
    c.created_at,
    'delegation'
  FROM chat c
  JOIN chat p ON p.id = c.parent_crew_chat_id
  WHERE c.kind = 'delegation'
    AND NOT EXISTS (SELECT 1 FROM delegation d WHERE d.child_chat_id = c.id)
    AND (
      (p.kind = 'crew' AND p.lead_profile_id IS NOT NULL)
      OR (p.kind = 'delegation' AND EXISTS (
        SELECT 1 FROM delegation pd WHERE pd.child_chat_id = p.id
      ))
    )
  UNION ALL
  SELECT c.id, c.project_id, 'human', c.created_by, c.created_at, 'chat_member'
  FROM chat c
  WHERE c.kind = 'collab'
  UNION ALL
  SELECT c.id, c.project_id, 'agent', p.endpoint_profile_id, p.created_at, 'collab'
  FROM chat c
  JOIN collab_participant p ON p.collab_chat_id = c.id
  WHERE c.kind = 'collab' AND p.endpoint_kind = 'agent'
    AND EXISTS (SELECT 1 FROM project_member pm WHERE pm.project_id = c.project_id AND pm.agent_profile_id = p.endpoint_profile_id)
  UNION ALL
  SELECT c.id, c.project_id, 'agent', e.lead_profile_id, p.created_at, 'collab'
  FROM chat c
  JOIN collab_participant p ON p.collab_chat_id = c.id AND p.endpoint_kind = 'crew'
  JOIN chat e ON e.id = p.entry_chat_id AND e.kind = 'crew'
  WHERE c.kind = 'collab' AND e.lead_profile_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM project_member pm WHERE pm.project_id = c.project_id AND pm.agent_profile_id = e.lead_profile_id)
  UNION ALL
  SELECT c.id, c.project_id, 'agent', pr.lead_profile_id, c.created_at, 'collab'
  FROM chat c
  JOIN project pr ON pr.id = c.project_id
  WHERE c.kind = 'collab' AND c.collab_kind = 'system' AND pr.lead_profile_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM project_member pm WHERE pm.project_id = c.project_id AND pm.agent_profile_id = pr.lead_profile_id);
