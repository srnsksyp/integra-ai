export type WorkspaceRole = "owner" | "admin" | "member" | "viewer";
export type WorkspacePermission = "view" | "create" | "join" | "manage" | "export" | "members" | "delete";
const permissions: Record<WorkspaceRole, readonly WorkspacePermission[]> = {
  owner: ["view", "create", "join", "manage", "export", "members", "delete"],
  admin: ["view", "create", "join", "manage", "export", "members"],
  member: ["view", "create", "join"],
  viewer: ["view"],
};
export function hasWorkspacePermission(role: WorkspaceRole | null | undefined, permission: WorkspacePermission): boolean {
  return role != null && Object.prototype.hasOwnProperty.call(permissions, role) && permissions[role].includes(permission);
}
