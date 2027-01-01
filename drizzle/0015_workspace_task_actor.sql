-- Keep task ownership with the workspace custodian while attributing changes
-- and self-assignment to the authenticated member who accepted the suggestion.
CREATE OR REPLACE FUNCTION accept_meeting_task_suggestion(
  p_id text,
  p_workspace_id text,
  p_owner text,
  p_actor text,
  p_title text,
  p_description text,
  p_priority meeting_task_priority,
  p_due_at timestamp,
  p_assignee text
) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  v_row meeting_task_suggestions%ROWTYPE;
  v_task_id text;
BEGIN
  SELECT s.* INTO v_row
  FROM meeting_task_suggestions s
  INNER JOIN meetings m
    ON m.id = s.meeting_id
   AND m.workspace_id = p_workspace_id
   AND m.user_id = p_owner
  WHERE s.id = p_id
    AND s.owner_id = p_owner
  FOR UPDATE OF s;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Suggestion not found or access denied';
  END IF;
  IF v_row.status <> 'pending' THEN
    RAISE EXCEPTION 'Suggestion has already been resolved';
  END IF;
  IF p_assignee IS NOT NULL AND p_assignee <> p_actor THEN
    RAISE EXCEPTION 'Only self-assignment is available';
  END IF;
  IF trim(p_title) = '' OR length(p_title) > 240 THEN
    RAISE EXCEPTION 'Invalid title';
  END IF;

  v_task_id := md5(random()::text || clock_timestamp()::text);
  INSERT INTO meeting_tasks (
    id, meeting_id, owner_id, assignee_id, suggestion_id,
    title, description, status, priority, due_at, changed_by
  )
  VALUES (
    v_task_id, v_row.meeting_id, p_owner, p_assignee, v_row.id,
    p_title, p_description, 'open', p_priority, p_due_at, p_actor
  );

  UPDATE meeting_task_suggestions
  SET status = 'accepted', updated_at = now()
  WHERE id = v_row.id;

  RETURN v_task_id;
END;
$$;
