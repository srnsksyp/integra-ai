BEGIN;
CREATE TYPE workspace_role AS ENUM ('owner', 'admin', 'member', 'viewer');
CREATE TABLE workspaces (
 id text PRIMARY KEY,
 name text NOT NULL,
 personal_user_id text UNIQUE REFERENCES "user"(id) ON DELETE CASCADE,
 created_at timestamp NOT NULL DEFAULT now()
);
CREATE TABLE workspace_members (
 workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
 user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
 role workspace_role NOT NULL,
 PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX workspace_members_user_idx ON workspace_members(user_id);
INSERT INTO workspaces (id, name, personal_user_id)
SELECT 'personal:' || id, 'Personal', id FROM "user";
INSERT INTO workspace_members (workspace_id, user_id, role)
SELECT id, personal_user_id, 'owner' FROM workspaces WHERE personal_user_id IS NOT NULL;
COMMIT;
