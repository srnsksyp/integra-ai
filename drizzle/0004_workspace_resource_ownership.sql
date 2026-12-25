BEGIN;
ALTER TABLE agents ADD COLUMN workspace_id text REFERENCES workspaces(id) ON DELETE RESTRICT;
ALTER TABLE meetings ADD COLUMN workspace_id text REFERENCES workspaces(id) ON DELETE RESTRICT;
UPDATE agents a SET workspace_id = w.id FROM workspaces w WHERE w.personal_user_id = a.user_id;
UPDATE meetings m SET workspace_id = w.id FROM workspaces w WHERE w.personal_user_id = m.user_id;
CREATE INDEX agents_workspace_idx ON agents(workspace_id);
CREATE INDEX meetings_workspace_idx ON meetings(workspace_id);
COMMIT;
