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
    );
