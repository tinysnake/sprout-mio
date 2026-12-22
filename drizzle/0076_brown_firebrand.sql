CREATE TABLE `approval_answer_revision` (
	`id` text PRIMARY KEY NOT NULL,
	`card_id` text NOT NULL,
	`project_id` text NOT NULL,
	`revision` integer NOT NULL,
	`answers` text NOT NULL,
	`submitted_by` text NOT NULL,
	`submitted_at` integer NOT NULL,
	`message_id` text,
	`edit_session_id` text,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`submitted_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`message_id`) REFERENCES `message`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`card_id`,`project_id`) REFERENCES `approval_card`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "approval_answer_revision_check" CHECK(typeof("approval_answer_revision"."revision") = 'integer' and "approval_answer_revision"."revision" >= 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `approval_answer_revision_unique` ON `approval_answer_revision` (`card_id`,`revision`);--> statement-breakpoint
CREATE UNIQUE INDEX `approval_answer_message_unique` ON `approval_answer_revision` (`message_id`) WHERE "approval_answer_revision"."message_id" is not null;--> statement-breakpoint
CREATE INDEX `approval_answer_card_idx` ON `approval_answer_revision` (`card_id`,`revision`);--> statement-breakpoint
CREATE TABLE `approval_card` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`chat_id` text NOT NULL,
	`anchor_message_id` text NOT NULL,
	`author_profile_id` text NOT NULL,
	`author_instance_id` text NOT NULL,
	`author_run_id` text NOT NULL,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`resolution` text,
	`title` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`questions` text NOT NULL,
	`timeout_message` text,
	`deadline_at` integer,
	`latest_answer_revision` integer DEFAULT 0 NOT NULL,
	`state_revision` integer DEFAULT 1 NOT NULL,
	`archive_at` integer,
	`archived_at` integer,
	`resolved_at` integer,
	`canceled_at` integer,
	`canceled_by_kind` text,
	`canceled_by_id` text,
	`cancel_reason` text,
	`interrupted_reason` text,
	`interrupted_by_message_id` text,
	`hidden_from_dashboard` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`author_profile_id`) REFERENCES `agent_profile`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`author_run_id`) REFERENCES `agent_run`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`chat_id`,`project_id`) REFERENCES `chat`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`anchor_message_id`,`chat_id`) REFERENCES `message`(`id`,`chat_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`author_instance_id`,`project_id`) REFERENCES `agent_instance`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "approval_card_kind_check" CHECK("approval_card"."kind" in ('blocking', 'answer_needed', 'report')),
	CONSTRAINT "approval_card_status_check" CHECK("approval_card"."status" in ('waiting','pending','unread','answered','read','canceled','timed_out','interrupted','archived')),
	CONSTRAINT "approval_card_resolution_check" CHECK("approval_card"."resolution" is null or "approval_card"."resolution" in ('answered','read','canceled','timed_out','interrupted')),
	CONSTRAINT "approval_card_revision_check" CHECK(typeof("approval_card"."latest_answer_revision") = 'integer' and "approval_card"."latest_answer_revision" >= 0 and typeof("approval_card"."state_revision") = 'integer' and "approval_card"."state_revision" >= 1),
	CONSTRAINT "approval_card_cancel_check" CHECK("approval_card"."canceled_by_kind" is null or "approval_card"."canceled_by_kind" in ('human','agent')),
	CONSTRAINT "approval_card_timeout_shape_check" CHECK(("approval_card"."deadline_at" is null) or ("approval_card"."kind" = 'blocking'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `approval_card_anchor_unique` ON `approval_card` (`anchor_message_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `approval_card_id_project_unique` ON `approval_card` (`id`,`project_id`);--> statement-breakpoint
CREATE INDEX `approval_card_project_status_idx` ON `approval_card` (`project_id`,`status`);--> statement-breakpoint
CREATE INDEX `approval_card_chat_idx` ON `approval_card` (`chat_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `approval_card_author_run_idx` ON `approval_card` (`author_run_id`);--> statement-breakpoint
CREATE INDEX `approval_card_deadline_idx` ON `approval_card` (`status`,`deadline_at`);--> statement-breakpoint
CREATE INDEX `approval_card_archive_idx` ON `approval_card` (`status`,`archive_at`);--> statement-breakpoint
CREATE TABLE `approval_delivery` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`card_id` text NOT NULL,
	`kind` text NOT NULL,
	`dedupe_key` text NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`target_profile_id` text NOT NULL,
	`target_instance_id` text NOT NULL,
	`target_chat_id` text NOT NULL,
	`message_id` text,
	`outcome` text,
	`state` text DEFAULT 'pending' NOT NULL,
	`reason` text,
	`fallback_wake` integer DEFAULT false NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer,
	`claim_run_id` text,
	`claim_expires_at` integer,
	`run_id` text,
	`delivered_via` text,
	`delivered_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`target_profile_id`) REFERENCES `agent_profile`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`message_id`) REFERENCES `message`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`claim_run_id`) REFERENCES `agent_run`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`) REFERENCES `agent_run`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`card_id`,`project_id`) REFERENCES `approval_card`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`target_instance_id`,`project_id`) REFERENCES `agent_instance`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "approval_delivery_kind_check" CHECK("approval_delivery"."kind" in ('blocking_outcome','answer_result')),
	CONSTRAINT "approval_delivery_state_check" CHECK("approval_delivery"."state" in ('pending','claimed','bound','delivered','attention','canceled')),
	CONSTRAINT "approval_delivery_via_check" CHECK("approval_delivery"."delivered_via" is null or "approval_delivery"."delivered_via" in ('tool_result','chat_input')),
	CONSTRAINT "approval_delivery_revision_check" CHECK(typeof("approval_delivery"."revision") = 'integer' and "approval_delivery"."revision" >= 0),
	CONSTRAINT "approval_delivery_attempts_check" CHECK("approval_delivery"."attempts" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `approval_delivery_dedupe_unique` ON `approval_delivery` (`dedupe_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `approval_delivery_message_unique` ON `approval_delivery` (`message_id`) WHERE "approval_delivery"."message_id" is not null;--> statement-breakpoint
CREATE INDEX `approval_delivery_card_idx` ON `approval_delivery` (`card_id`,`revision`);--> statement-breakpoint
CREATE INDEX `approval_delivery_state_idx` ON `approval_delivery` (`state`,`next_attempt_at`);--> statement-breakpoint
CREATE INDEX `approval_delivery_claim_idx` ON `approval_delivery` (`state`,`claim_expires_at`);--> statement-breakpoint
CREATE TABLE `approval_edit_session` (
	`id` text PRIMARY KEY NOT NULL,
	`card_id` text NOT NULL,
	`project_id` text NOT NULL,
	`user_id` text NOT NULL,
	`state` text NOT NULL,
	`started_at` integer NOT NULL,
	`last_activity_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`ended_at` integer,
	`end_reason` text,
	`base_revision` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`card_id`,`project_id`) REFERENCES `approval_card`(`id`,`project_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "approval_edit_session_state_check" CHECK("approval_edit_session"."state" in ('active','ended')),
	CONSTRAINT "approval_edit_session_reason_check" CHECK("approval_edit_session"."end_reason" is null or "approval_edit_session"."end_reason" in ('submitted','exited','idle','canceled','archived')),
	CONSTRAINT "approval_edit_session_base_check" CHECK(typeof("approval_edit_session"."base_revision") = 'integer' and "approval_edit_session"."base_revision" >= 1),
	CONSTRAINT "approval_edit_session_time_check" CHECK("approval_edit_session"."expires_at" >= "approval_edit_session"."started_at")
);
--> statement-breakpoint
CREATE UNIQUE INDEX `approval_edit_session_active_unique` ON `approval_edit_session` (`card_id`) WHERE "approval_edit_session"."state" = 'active';--> statement-breakpoint
CREATE INDEX `approval_edit_session_card_idx` ON `approval_edit_session` (`card_id`,`state`);--> statement-breakpoint
CREATE INDEX `approval_edit_session_expiry_idx` ON `approval_edit_session` (`state`,`expires_at`);--> statement-breakpoint
CREATE TABLE `approval_read_marker` (
	`card_id` text NOT NULL,
	`user_id` text NOT NULL,
	`read_at` integer NOT NULL,
	PRIMARY KEY(`card_id`, `user_id`),
	FOREIGN KEY (`card_id`) REFERENCES `approval_card`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
DROP VIEW `chat_effective_member`;--> statement-breakpoint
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
;