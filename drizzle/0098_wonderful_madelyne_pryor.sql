PRAGMA foreign_keys=OFF;--> statement-breakpoint
DROP VIEW IF EXISTS `chat_effective_member`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `agent_run_history_revision_insert`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `chat_kind_immutable`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `message_history_revision_insert`;--> statement-breakpoint
CREATE TABLE `__new_chat` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`kind` text NOT NULL,
	`collab_kind` text,
	`title` text,
	`parent_crew_chat_id` text,
	`lead_profile_id` text,
	`crew_rules` text,
	`crew_epoch` integer DEFAULT 0 NOT NULL,
	`archived_at` integer,
	`owner_kind` text NOT NULL,
	`owner_id` text NOT NULL,
	`governance_revision` integer DEFAULT 0 NOT NULL,
	`history_revision` integer DEFAULT 0 NOT NULL,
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
	CONSTRAINT "chat_crew_rules_check" CHECK("__new_chat"."crew_rules" is null or ("__new_chat"."kind" = 'crew' and length(trim("__new_chat"."crew_rules")) between 1 and 8000)),
	CONSTRAINT "chat_delegation_parent_check" CHECK(("__new_chat"."kind" = 'delegation' and "__new_chat"."parent_crew_chat_id" is not null) or ("__new_chat"."kind" <> 'delegation' and "__new_chat"."parent_crew_chat_id" is null)),
	CONSTRAINT "chat_delegation_owner_check" CHECK("__new_chat"."kind" <> 'delegation' or ("__new_chat"."owner_kind" = 'human' and "__new_chat"."owner_id" = "__new_chat"."created_by")),
	CONSTRAINT "chat_lead_scope_check" CHECK("__new_chat"."kind" = 'crew' or "__new_chat"."lead_profile_id" is null)
);
--> statement-breakpoint
INSERT INTO `__new_chat`("id", "project_id", "kind", "collab_kind", "title", "parent_crew_chat_id", "lead_profile_id", "crew_epoch", "archived_at", "owner_kind", "owner_id", "governance_revision", "history_revision", "created_by", "created_at", "updated_at") SELECT "id", "project_id", "kind", "collab_kind", "title", "parent_crew_chat_id", "lead_profile_id", "crew_epoch", "archived_at", "owner_kind", "owner_id", "governance_revision", "history_revision", "created_by", "created_at", "updated_at" FROM `chat`;--> statement-breakpoint
DROP TABLE `chat`;--> statement-breakpoint
ALTER TABLE `__new_chat` RENAME TO `chat`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `chat_id_project_unique` ON `chat` (`id`,`project_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `chat_project_system_collab_unique` ON `chat` (`project_id`) WHERE "chat"."kind" = 'collab' and "chat"."collab_kind" = 'system';--> statement-breakpoint
CREATE INDEX `chat_project_updated_idx` ON `chat` (`project_id`,`updated_at`,`id`);--> statement-breakpoint
CREATE INDEX `chat_project_owner_idx` ON `chat` (`project_id`,`owner_kind`,`owner_id`);--> statement-breakpoint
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
    AND EXISTS (SELECT 1 FROM project_member pm WHERE pm.project_id = c.project_id AND pm.agent_profile_id = pr.lead_profile_id);--> statement-breakpoint
CREATE TRIGGER `agent_run_history_revision_insert`
AFTER INSERT ON `agent_run`
WHEN NEW.history_revision = 0
BEGIN
  UPDATE `agent_run` SET history_revision = COALESCE((SELECT history_revision FROM `chat` WHERE id = NEW.chat_id), 0)
  WHERE rowid = NEW.rowid;
END;--> statement-breakpoint
CREATE TRIGGER `chat_kind_immutable` BEFORE UPDATE OF kind, project_id, id, created_by ON chat
WHEN NEW.kind <> OLD.kind OR NEW.project_id <> OLD.project_id OR
     NEW.id <> OLD.id OR NEW.created_by <> OLD.created_by
BEGIN
  SELECT RAISE(ABORT, 'chat_identity_immutable');
END;--> statement-breakpoint
CREATE TRIGGER `message_history_revision_insert`
AFTER INSERT ON `message`
WHEN NEW.history_revision = 0 AND NEW.task_id IS NULL AND NEW.sender_kind NOT IN ('assistant_event','assistant_work','automation')
BEGIN
  UPDATE `message` SET history_revision = COALESCE((SELECT history_revision FROM `chat` WHERE id = NEW.chat_id), 0)
  WHERE rowid = NEW.rowid;
END;--> statement-breakpoint
PRAGMA foreign_keys=ON;
