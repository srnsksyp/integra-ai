BEGIN;
CREATE TYPE workspace_role AS ENUM ('owner', 'admin', 'member', 'viewer');
CREATE TABLE workspaces (
 id text PRIMARY KEY,
 name text NOT NULL,
 owner_user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
 personal_user_id text UNIQUE REFERENCES "user"(id) ON DELETE CASCADE,
 created_at timestamp NOT NULL DEFAULT now(),
 CONSTRAINT workspaces_personal_owner_check CHECK (personal_user_id IS NULL OR personal_user_id = owner_user_id)
);
CREATE TABLE workspace_members (
 workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
 user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
 role workspace_role NOT NULL,
 PRIMARY KEY (workspace_id, user_id)
);
CREATE UNIQUE INDEX workspaces_custodian_idx ON workspaces(id, owner_user_id);
CREATE UNIQUE INDEX workspace_members_one_owner_idx ON workspace_members(workspace_id) WHERE role = 'owner';
CREATE INDEX workspace_members_user_idx ON workspace_members(user_id);
INSERT INTO workspaces (id, name, owner_user_id, personal_user_id)
SELECT 'personal:' || id, 'Personal', id, id FROM "user";
INSERT INTO workspace_members (workspace_id, user_id, role)
SELECT id, personal_user_id, 'owner' FROM workspaces;
ALTER TABLE agents ADD COLUMN workspace_id text REFERENCES workspaces(id) ON DELETE CASCADE;
ALTER TABLE meetings ADD COLUMN workspace_id text REFERENCES workspaces(id) ON DELETE CASCADE;
UPDATE agents SET workspace_id = 'personal:' || user_id;
UPDATE meetings SET workspace_id = 'personal:' || user_id;
ALTER TABLE agents ALTER COLUMN workspace_id SET NOT NULL;
ALTER TABLE meetings ALTER COLUMN workspace_id SET NOT NULL;
CREATE INDEX agents_workspace_idx ON agents(workspace_id);
CREATE INDEX meetings_workspace_idx ON meetings(workspace_id);
CREATE UNIQUE INDEX agents_workspace_id_idx ON agents(id, workspace_id);
ALTER TABLE agents ADD CONSTRAINT agents_workspace_custodian_fk FOREIGN KEY (workspace_id, user_id) REFERENCES workspaces(id, owner_user_id);
ALTER TABLE meetings ADD CONSTRAINT meetings_workspace_custodian_fk FOREIGN KEY (workspace_id, user_id) REFERENCES workspaces(id, owner_user_id);
ALTER TABLE meetings ADD CONSTRAINT meetings_agent_workspace_fk
 FOREIGN KEY (agent_id, workspace_id) REFERENCES agents(id, workspace_id);
ALTER TABLE meeting_series ADD COLUMN workspace_id text REFERENCES workspaces(id) ON DELETE CASCADE;
UPDATE meeting_series SET workspace_id = 'personal:' || user_id;
ALTER TABLE meeting_series ALTER COLUMN workspace_id SET NOT NULL;
CREATE INDEX meeting_series_workspace_idx ON meeting_series(workspace_id, status);
CREATE UNIQUE INDEX meeting_series_workspace_id_idx ON meeting_series(id, workspace_id);
ALTER TABLE meeting_series ADD CONSTRAINT meeting_series_workspace_custodian_fk
 FOREIGN KEY (workspace_id, user_id) REFERENCES workspaces(id, owner_user_id);
ALTER TABLE meeting_series ADD CONSTRAINT meeting_series_agent_workspace_fk
 FOREIGN KEY (agent_id, workspace_id) REFERENCES agents(id, workspace_id);
ALTER TABLE meetings ADD CONSTRAINT meetings_series_workspace_fk
 FOREIGN KEY (series_id, workspace_id) REFERENCES meeting_series(id, workspace_id);
COMMIT;
