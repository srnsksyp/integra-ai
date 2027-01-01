BEGIN;
-- All pre-workspace retention data belonged to the account's personal workspace.
-- Preserve the scope even after a meeting (or a user linked to an audit) disappears.
ALTER TABLE meeting_export_requests ADD COLUMN workspace_id text;
ALTER TABLE meeting_deletion_requests ADD COLUMN workspace_id text;
ALTER TABLE meeting_deletion_audit ADD COLUMN workspace_id text;
UPDATE meeting_export_requests SET workspace_id = 'personal:' || user_id;
UPDATE meeting_deletion_requests SET workspace_id = 'personal:' || user_id;
ALTER TABLE meeting_export_requests ALTER COLUMN workspace_id SET NOT NULL;
ALTER TABLE meeting_deletion_requests ALTER COLUMN workspace_id SET NOT NULL;

-- Backfill under the migration's exclusive table lock, then restore the
-- original append-only guard with the new scope included in its checks.
ALTER TABLE meeting_deletion_audit DISABLE TRIGGER prevent_meeting_deletion_audit_mutation_trigger;
UPDATE meeting_deletion_audit SET workspace_id = 'personal:' || user_id WHERE user_id IS NOT NULL;
ALTER TABLE meeting_deletion_audit ENABLE TRIGGER prevent_meeting_deletion_audit_mutation_trigger;
ALTER TABLE meeting_deletion_audit ADD CONSTRAINT meeting_deletion_audit_scope_check
  CHECK (user_id IS NULL OR workspace_id IS NOT NULL);

CREATE OR REPLACE FUNCTION prevent_meeting_deletion_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'meeting_deletion_audit is append-only and rows cannot be deleted';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS NOT DISTINCT FROM OLD.id
      AND NEW.workspace_id IS NOT DISTINCT FROM OLD.workspace_id
      AND NEW.target_meeting_id IS NOT DISTINCT FROM OLD.target_meeting_id
      AND NEW.target_meeting_name IS NOT DISTINCT FROM OLD.target_meeting_name
      AND NEW.action IS NOT DISTINCT FROM OLD.action
      AND NEW.status IS NOT DISTINCT FROM OLD.status
      AND NEW.details IS NOT DISTINCT FROM OLD.details
      AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
      AND (NEW.user_id IS NOT DISTINCT FROM OLD.user_id OR (NEW.user_id IS NULL AND NOT EXISTS (SELECT 1 FROM "user" WHERE id = OLD.user_id)))
      AND (NEW.actor_id IS NOT DISTINCT FROM OLD.actor_id OR (NEW.actor_id IS NULL AND NOT EXISTS (SELECT 1 FROM "user" WHERE id = OLD.actor_id)))
      AND (NEW.meeting_id IS NOT DISTINCT FROM OLD.meeting_id OR (NEW.meeting_id IS NULL AND NOT EXISTS (SELECT 1 FROM meetings WHERE id = OLD.meeting_id)))
      AND (NEW.deletion_request_id IS NOT DISTINCT FROM OLD.deletion_request_id OR (NEW.deletion_request_id IS NULL AND NOT EXISTS (SELECT 1 FROM meeting_deletion_requests WHERE id = OLD.deletion_request_id)))
      AND (NEW.export_request_id IS NOT DISTINCT FROM OLD.export_request_id OR (NEW.export_request_id IS NULL AND NOT EXISTS (SELECT 1 FROM meeting_export_requests WHERE id = OLD.export_request_id)))
    THEN
      RETURN NEW;
    END IF;

    RAISE EXCEPTION 'meeting_deletion_audit is append-only and rows cannot be modified';
  END IF;

  RETURN NULL;
END;
$$;

CREATE INDEX meeting_export_requests_workspace_created_idx ON meeting_export_requests(workspace_id, created_at);
CREATE INDEX meeting_deletion_requests_workspace_created_idx ON meeting_deletion_requests(workspace_id, created_at);
CREATE INDEX meeting_deletion_audit_workspace_created_idx ON meeting_deletion_audit(workspace_id, created_at);
COMMIT;
