DROP INDEX `agent_run_one_active_instance`;--> statement-breakpoint
CREATE UNIQUE INDEX `agent_run_one_active_instance` ON `agent_run` (`instance_id`,`side`) WHERE "agent_run"."status" = 'running' OR ("agent_run"."status" = 'queued' AND "agent_run"."origin_run_id" IS NULL);--> statement-breakpoint
CREATE TRIGGER agent_run_origin_scope_insert BEFORE INSERT ON agent_run
WHEN NEW.origin_run_id IS NOT NULL AND NOT EXISTS (
 SELECT 1 FROM agent_run v WHERE v.id = NEW.origin_run_id AND v.side = 'chat'
 AND v.instance_id = NEW.instance_id AND v.chat_id = NEW.chat_id AND v.project_id = NEW.project_id
)
BEGIN
 SELECT RAISE(ABORT, 'agent_run_origin_scope');
END;--> statement-breakpoint
CREATE TRIGGER agent_run_origin_scope_update BEFORE UPDATE OF origin_run_id, instance_id, chat_id, project_id ON agent_run
WHEN NEW.origin_run_id IS NOT NULL AND NOT EXISTS (
 SELECT 1 FROM agent_run v WHERE v.id = NEW.origin_run_id AND v.side = 'chat'
 AND v.instance_id = NEW.instance_id AND v.chat_id = NEW.chat_id AND v.project_id = NEW.project_id
)
BEGIN
 SELECT RAISE(ABORT, 'agent_run_origin_scope');
END;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
DROP VIEW IF EXISTS `chat_effective_member`;--> statement-breakpoint
CREATE TABLE `__new_project` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`runtime_policy` text,
	`kind` text DEFAULT 'custom' NOT NULL,
	`agent_prompt` text,
	`description` text,
	`lead_profile_id` text,
	`created_by` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`lead_profile_id`) REFERENCES `agent_profile`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "project_kind_check" CHECK("__new_project"."kind" IN ('coding', 'work', 'custom')),
	CONSTRAINT "project_agent_prompt_check" CHECK("__new_project"."agent_prompt" IS NULL OR length("__new_project"."agent_prompt") <= 2000)
);
--> statement-breakpoint
INSERT INTO `__new_project`("id", "name", "runtime_policy", "kind", "agent_prompt", "description", "lead_profile_id", "created_by", "created_at", "updated_at") SELECT "id", "name", "runtime_policy", "kind", "agent_prompt", "description", "lead_profile_id", "created_by", "created_at", "updated_at" FROM `project`;--> statement-breakpoint
DROP TABLE `project`;--> statement-breakpoint
ALTER TABLE `__new_project` RENAME TO `project`;--> statement-breakpoint
CREATE UNIQUE INDEX `project_id_owner_unique` ON `project` (`id`,`created_by`);--> statement-breakpoint
-- Preserve the previous worker's project membership even for older raw data.
INSERT OR IGNORE INTO project_member (project_id, agent_profile_id, added_by, added_at)
SELECT p.id, ap.id, p.created_by, p.created_at
FROM project p JOIN agent_profile ap ON ap.id = p.lead_profile_id AND ap.purpose = 'worker';
--> statement-breakpoint
DROP TRIGGER IF EXISTS `agent_profile_purpose_immutable`;--> statement-breakpoint
CREATE TEMP TABLE `__stage4b_account_assistant` (
	`owner_id` text PRIMARY KEY NOT NULL,
	`profile_id` text NOT NULL
);
--> statement-breakpoint
CREATE TEMP TABLE `__stage4b_old_assistants` (`profile_id` text PRIMARY KEY NOT NULL);
--> statement-breakpoint
INSERT INTO `__stage4b_old_assistants` (`profile_id`)
SELECT `id` FROM `agent_profile` WHERE `purpose` = 'assistant';
--> statement-breakpoint
-- Prefer an existing account assistant: earliest managed assistant if the
-- owner has one, otherwise the original default worker (Amenda) if present,
-- otherwise create one canonical Lulu assistant for the account.
INSERT INTO `__stage4b_account_assistant` (`owner_id`, `profile_id`)
SELECT o.`owner_id`,
	COALESCE(
		(SELECT ap.`id`
		 FROM `agent_profile` ap
		 WHERE ap.`created_by` = o.`owner_id` AND ap.`purpose` = 'assistant'
		 ORDER BY ap.`created_at` ASC, ap.`id` ASC
		 LIMIT 1),
		(SELECT ap.`id`
		 FROM `agent_profile` ap
		 WHERE ap.`created_by` = o.`owner_id` AND ap.`purpose` = 'worker'
		   AND ap.`name` IN ('Amenda', 'Amenda · ' || o.`owner_id`)
		 ORDER BY ap.`created_at` ASC, ap.`id` ASC
		 LIMIT 1),
		'agp_' || lower(hex(randomblob(16)))
	)
FROM (
	SELECT DISTINCT `created_by` AS `owner_id` FROM `project`
	UNION
	SELECT DISTINCT `created_by` AS `owner_id` FROM `agent_profile`
	WHERE `purpose` = 'assistant'
) o;
--> statement-breakpoint
UPDATE `agent_profile`
SET `purpose` = 'assistant',
	`name` = CASE
		WHEN EXISTS (
			SELECT 1 FROM `agent_profile` other
			WHERE other.`created_by` = `agent_profile`.`created_by`
			  AND other.`id` <> `agent_profile`.`id`
			  AND other.`name` = 'Lulu'
		) THEN 'Lulu · ' || substr(`id`, 5, 8)
		ELSE 'Lulu'
	END,
	`job_title` = NULL,
	`description` = NULL,
	`persona` = '随和明快，说话简短。' || char(10) || '主动接住杂事，把待办和上下文整理清楚。' || char(10) || '需要判断的事先问，不替人做决定。',
	`chat_side_enabled` = 1,
	`chat_side_assistant` = 1,
	`updated_at` = (SELECT COALESCE(MAX(p.`updated_at`), unixepoch()) FROM `project` p WHERE p.`created_by` = `agent_profile`.`created_by`)
WHERE `id` IN (SELECT `profile_id` FROM `__stage4b_account_assistant`);
--> statement-breakpoint
INSERT INTO `agent_profile` (
	`id`, `name`, `purpose`, `job_title`, `description`, `persona`, `harness`,
	`model`, `effort`, `chat_side_enabled`, `chat_side_assistant`, `chat_side_model`,
	`chat_side_effort`, `created_by`, `created_at`, `updated_at`
)
SELECT a.`profile_id`,
	CASE
		WHEN EXISTS (
			SELECT 1 FROM `agent_profile` ap
			WHERE ap.`created_by` = a.`owner_id` AND ap.`name` = 'Lulu'
		) THEN 'Lulu · ' || substr(a.`profile_id`, 5, 8)
		ELSE 'Lulu'
	END,
	'assistant', NULL, NULL,
	'随和明快，说话简短。' || char(10) || '主动接住杂事，把待办和上下文整理清楚。' || char(10) || '需要判断的事先问，不替人做决定。',
	'pi', NULL, NULL, 1, 1, NULL, NULL,
	a.`owner_id`,
	COALESCE((SELECT MIN(p.`created_at`) FROM `project` p WHERE p.`created_by` = a.`owner_id`), unixepoch()),
	COALESCE((SELECT MAX(p.`updated_at`) FROM `project` p WHERE p.`created_by` = a.`owner_id`), unixepoch())
FROM `__stage4b_account_assistant` a
WHERE NOT EXISTS (SELECT 1 FROM `agent_profile` ap WHERE ap.`id` = a.`profile_id`);
--> statement-breakpoint
-- One assistant per account: canonical assistant keeps the role; additional
-- legacy assistant profiles remain as ordinary workers with their history.
UPDATE `agent_profile`
SET `purpose` = 'worker',
	`chat_side_enabled` = 0,
	`chat_side_assistant` = 0,
	`updated_at` = unixepoch()
WHERE `purpose` = 'assistant'
  AND `id` NOT IN (SELECT `profile_id` FROM `__stage4b_account_assistant`);
--> statement-breakpoint
-- Ensure the canonical assistant is a member of every project owned by its account.
INSERT OR IGNORE INTO `project_member` (`project_id`, `agent_profile_id`, `added_by`, `added_at`)
SELECT p.`id`, a.`profile_id`, p.`created_by`, p.`created_at`
FROM `project` p
JOIN `__stage4b_account_assistant` a ON a.`owner_id` = p.`created_by`;
--> statement-breakpoint
UPDATE `project`
SET `lead_profile_id` = (
	SELECT a.`profile_id` FROM `__stage4b_account_assistant` a
	WHERE a.`owner_id` = `project`.`created_by`
);
--> statement-breakpoint
-- Retain every legacy profile row and its history. Extra assistant profiles are
-- no longer project members and are not referenced by any active project.
DELETE FROM `project_member`
WHERE `agent_profile_id` IN (SELECT `profile_id` FROM `__stage4b_old_assistants`)
  AND `agent_profile_id` <> (SELECT `lead_profile_id` FROM `project` WHERE `id` = `project_member`.`project_id`);
--> statement-breakpoint
DROP TABLE `__stage4b_old_assistants`;--> statement-breakpoint
DROP TABLE `__stage4b_account_assistant`;--> statement-breakpoint
CREATE TRIGGER project_one_assistant BEFORE INSERT ON project_member
WHEN EXISTS (SELECT 1 FROM agent_profile WHERE id = NEW.agent_profile_id AND purpose = 'assistant')
 AND EXISTS (SELECT 1 FROM project WHERE id = NEW.project_id AND lead_profile_id IS NOT NULL AND lead_profile_id <> NEW.agent_profile_id)
BEGIN
 SELECT RAISE(ABORT, 'project_already_has_assistant');
END;--> statement-breakpoint
CREATE TRIGGER project_assistant_member_update BEFORE UPDATE OF project_id, agent_profile_id ON project_member
WHEN (OLD.project_id <> NEW.project_id OR OLD.agent_profile_id <> NEW.agent_profile_id)
 AND EXISTS (SELECT 1 FROM agent_profile WHERE id IN (NEW.agent_profile_id, OLD.agent_profile_id) AND purpose = 'assistant')
BEGIN
 SELECT RAISE(ABORT, 'project_assistant_cannot_be_removed');
END;--> statement-breakpoint
CREATE TRIGGER `project_lead_assistant_insert`
BEFORE INSERT ON project
WHEN NEW.`lead_profile_id` IS NOT NULL AND NOT EXISTS (
	SELECT 1 FROM `agent_profile`
	WHERE `id` = NEW.`lead_profile_id` AND `purpose` = 'assistant' AND `created_by` = NEW.`created_by`
      AND chat_side_enabled = 1 AND chat_side_assistant = 1
)
BEGIN
	SELECT RAISE(ABORT, 'project_lead_not_assistant');
END;--> statement-breakpoint
CREATE TRIGGER `project_auto_assistant_insert`
AFTER INSERT ON project
WHEN NEW.`lead_profile_id` IS NULL
BEGIN
	INSERT OR IGNORE INTO `agent_profile` (
		`id`, `name`, `purpose`, `job_title`, `description`, `persona`, `harness`,
		`model`, `effort`, `chat_side_enabled`, `chat_side_assistant`, `chat_side_model`,
		`chat_side_effort`, `created_by`, `created_at`, `updated_at`
	)
	SELECT
		'agp_' || lower(hex(randomblob(16))),
		CASE
			WHEN EXISTS (
				SELECT 1 FROM `agent_profile`
				WHERE `created_by` = NEW.`created_by` AND `name` = 'Lulu'
			) THEN 'Lulu · ' || substr(NEW.`id`, 5, 8)
			ELSE 'Lulu'
		END,
		'assistant', NULL, NULL,
		'随和明快，说话简短。' || char(10) || '主动接住杂事，把待办和上下文整理清楚。' || char(10) || '需要判断的事先问，不替人做决定。',
		'pi', NULL, NULL, 1, 1, NULL, NULL,
		NEW.`created_by`, NEW.`created_at`, NEW.`updated_at`
	WHERE NOT EXISTS (
		SELECT 1 FROM `agent_profile`
		WHERE `created_by` = NEW.`created_by` AND `purpose` = 'assistant'
	);
	INSERT OR IGNORE INTO `project_member` (`project_id`, `agent_profile_id`, `added_by`, `added_at`)
	SELECT NEW.`id`, ap.`id`, NEW.`created_by`, NEW.`created_at`
	FROM `agent_profile` ap
	WHERE ap.`id` = (
		SELECT a.`id` FROM `agent_profile` a
		WHERE a.`created_by` = NEW.`created_by` AND a.`purpose` = 'assistant'
		ORDER BY a.`created_at` ASC, a.`id` ASC LIMIT 1
	);
	UPDATE `project`
	SET `lead_profile_id` = (
		SELECT a.`id` FROM `agent_profile` a
		WHERE a.`created_by` = NEW.`created_by` AND a.`purpose` = 'assistant'
		ORDER BY a.`created_at` ASC, a.`id` ASC LIMIT 1
	)
	WHERE `id` = NEW.`id` AND `lead_profile_id` IS NULL;
END;--> statement-breakpoint
CREATE TRIGGER `project_ensure_lead_member_insert`
AFTER INSERT ON project
WHEN NEW.`lead_profile_id` IS NOT NULL AND NOT EXISTS (
	SELECT 1 FROM `project_member`
	WHERE `project_id` = NEW.`id` AND `agent_profile_id` = NEW.`lead_profile_id`
)
BEGIN
	INSERT INTO `project_member` (`project_id`, `agent_profile_id`, `added_by`, `added_at`)
	VALUES (NEW.`id`, NEW.`lead_profile_id`, NEW.`created_by`, NEW.`created_at`);
END;--> statement-breakpoint
CREATE TRIGGER `project_lead_assistant_update`
BEFORE UPDATE OF `lead_profile_id` ON project
WHEN NEW.`lead_profile_id` IS NULL OR NOT EXISTS (
	SELECT 1 FROM `agent_profile`
	WHERE `id` = NEW.`lead_profile_id` AND `purpose` = 'assistant' AND `created_by` = NEW.`created_by`
      AND chat_side_enabled = 1 AND chat_side_assistant = 1
)
	OR (OLD.`lead_profile_id` IS NOT NULL AND OLD.`lead_profile_id` <> NEW.`lead_profile_id`)
	OR NOT EXISTS (
		SELECT 1 FROM `project_member`
		WHERE `project_id` = NEW.`id` AND `agent_profile_id` = NEW.`lead_profile_id`
	)
BEGIN
	SELECT RAISE(ABORT, 'project_lead_must_be_assistant_member');
END;--> statement-breakpoint
CREATE TRIGGER `project_assistant_purpose_immutable`
BEFORE UPDATE OF `purpose` ON agent_profile
WHEN OLD.purpose <> NEW.purpose AND EXISTS (SELECT 1 FROM project_member WHERE agent_profile_id = OLD.id)
BEGIN
	SELECT RAISE(ABORT, 'project_assistant_purpose_immutable');
END;--> statement-breakpoint
CREATE TRIGGER `project_assistant_profile_delete_forbidden`
BEFORE DELETE ON agent_profile
WHEN EXISTS (SELECT 1 FROM `project` WHERE `lead_profile_id` = OLD.`id`)
	OR (OLD.`purpose` = 'assistant' AND OLD.`created_by` <> '')
BEGIN
	SELECT RAISE(ABORT, 'project_assistant_cannot_be_deleted');
END;--> statement-breakpoint
CREATE TRIGGER `project_assistant_member_delete_forbidden`
BEFORE DELETE ON project_member
WHEN EXISTS (
	SELECT 1 FROM `project`
	WHERE `id` = OLD.`project_id` AND `lead_profile_id` = OLD.`agent_profile_id`
)
BEGIN
	SELECT RAISE(ABORT, 'project_assistant_cannot_be_removed');
END;--> statement-breakpoint
CREATE TRIGGER project_assistant_flags_immutable
BEFORE UPDATE OF chat_side_enabled, chat_side_assistant, created_by ON agent_profile
WHEN (EXISTS (SELECT 1 FROM project WHERE lead_profile_id = OLD.id) OR OLD.purpose = 'assistant')
 AND (
  NEW.created_by <> OLD.created_by
  OR (NEW.chat_side_enabled IN (0,1) AND NEW.chat_side_assistant IN (0,1)
      AND (NEW.chat_side_enabled <> 1 OR NEW.chat_side_assistant <> 1))
 )
BEGIN
 SELECT RAISE(ABORT, 'project_assistant_flags_immutable');
END;--> statement-breakpoint
CREATE TRIGGER agent_profile_purpose_immutable BEFORE UPDATE OF purpose ON agent_profile WHEN NEW.purpose != OLD.purpose BEGIN SELECT RAISE(ABORT, 'agent purpose is immutable'); END;--> statement-breakpoint
CREATE UNIQUE INDEX `agent_profile_one_account_assistant` ON `agent_profile` (`created_by`) WHERE `purpose` = 'assistant';--> statement-breakpoint
INSERT OR IGNORE INTO chat_member(chat_id, member_kind, member_id, added_at)
SELECT c.id, 'agent', p.lead_profile_id, c.created_at
FROM chat c JOIN project p ON p.id = c.project_id WHERE c.kind = 'crew';
--> statement-breakpoint
UPDATE chat
SET lead_profile_id = (SELECT lead_profile_id FROM project WHERE id = chat.project_id),
    crew_epoch = crew_epoch + 1,
    governance_revision = governance_revision + 1
WHERE kind = 'crew' AND lead_profile_id IS NOT (SELECT lead_profile_id FROM project WHERE id = chat.project_id);
--> statement-breakpoint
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
PRAGMA foreign_keys=ON;
