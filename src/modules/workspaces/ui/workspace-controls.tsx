"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTRPC } from "@/trpc/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { hasWorkspacePermission, canChangeMember } from "../server/permissions";

export function WorkspaceSwitcher() {
  const trpc = useTRPC();
  const workspace = useQuery(trpc.workspaces.list.queryOptions());
  const switchWorkspace = useMutation(trpc.workspaces.select.mutationOptions({
    onSuccess: () => { window.location.assign("/meetings"); },
  }));
  return (
    <div className="min-w-0 space-y-1">
      <label className="sr-only" htmlFor="workspace-selector">Workspace</label>
      <select id="workspace-selector" aria-label="Workspace" className="max-w-40 rounded border bg-background px-2 py-2 text-sm"
        disabled={workspace.isPending || workspace.isError || switchWorkspace.isPending}
        value={workspace.data?.items.some(w => w.id === workspace.data?.selected) ? workspace.data?.selected : ""}
        onChange={event => switchWorkspace.mutate({ id: event.target.value })}>
        <option value="" disabled>{workspace.isPending ? "Loading workspaces…" : "Select workspace"}</option>
        {workspace.data?.items.map(w => <option key={w.id} value={w.id}>{w.name} · {w.role}</option>)}
      </select>
      {(workspace.isError || switchWorkspace.isError) && <p role="alert" className="text-xs text-destructive">Unable to change workspace. <button type="button" onClick={() => void workspace.refetch()}>Retry</button></p>}
    </div>
  );
}

export function WorkspaceSettings() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const workspace = useQuery(trpc.workspaces.list.queryOptions());
  const selected = workspace.data?.items.find(w => w.id === workspace.data?.selected);
  const canManage = !!selected && !selected.personalUserId && hasWorkspacePermission(selected.role, "members");
  const workspaceId = selected?.id ?? "";
  const members = useQuery(trpc.workspaces.members.queryOptions({ workspaceId }, { enabled: canManage }));
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"admin" | "member" | "viewer">("member");
  const refresh = () => queryClient.invalidateQueries(trpc.workspaces.members.queryOptions({ workspaceId }));
  const create = useMutation(trpc.workspaces.create.mutationOptions({ onSuccess: () => {
    setName(""); void queryClient.invalidateQueries(trpc.workspaces.list.queryOptions());
  } }));
  const add = useMutation(trpc.workspaces.setMember.mutationOptions({ onSuccess: () => { setEmail(""); void refresh(); } }));
  const remove = useMutation(trpc.workspaces.removeMember.mutationOptions({ onSuccess: () => void refresh() }));
  const error = create.error ?? add.error ?? remove.error;
  return (
    <section className="rounded-lg border bg-card p-4 space-y-4" aria-labelledby="workspace-settings">
      <h2 className="font-semibold text-lg" id="workspace-settings">Workspaces</h2>
      <p className="text-sm text-muted-foreground">Create a shared workspace or manage members of the selected organization. Personal workspaces cannot be shared.</p>
      <form className="flex gap-2" onSubmit={event => { event.preventDefault(); if (name.trim()) create.mutate({ name }); }}>
        <Input aria-label="Organization name" placeholder="Organization name" maxLength={80} value={name} onChange={event => setName(event.target.value)} />
        <Button disabled={create.isPending || !name.trim()}>{create.isPending ? "Creating…" : "Create"}</Button>
      </form>
      {create.isSuccess && <p role="status" className="text-sm">Workspace created. Select it using the workspace switcher.</p>}
      {workspace.isPending && <p role="status">Loading workspaces…</p>}
      {workspace.isError && <p role="alert">Could not load workspaces.</p>}
      {canManage && (
        <>
          <h3 className="font-medium">Members of {selected.name}</h3>
          <form className="flex flex-wrap gap-2" onSubmit={event => { event.preventDefault(); add.mutate({ workspaceId, email, role }); }}>
            <Input aria-label="Verified member email" type="email" required placeholder="Member email" value={email} onChange={event => setEmail(event.target.value)} className="flex-1" />
            <select aria-label="Member role" className="rounded border bg-background px-2" value={role}
              onChange={event => setRole(event.target.value as typeof role)}>
              <option value="member">Member</option><option value="viewer">Viewer</option>
              {selected.role === "owner" && <option value="admin">Admin</option>}
            </select>
            <Button disabled={add.isPending || !email.trim()}>{add.isPending ? "Saving…" : "Add or update"}</Button>
          </form>
          {members.isPending && <p role="status">Loading members…</p>}
          {members.isError && <p role="alert">Could not load members.</p>}
          <ul className="divide-y">
            {members.data?.map(member => <li key={member.userId} className="flex items-center justify-between gap-2 py-2">
              <div className="min-w-0"><p className="font-medium truncate">{member.name}</p><p className="text-xs text-muted-foreground truncate">{member.email} · {member.role}</p></div>
              {canChangeMember(selected.role, member.role, null) && <Button variant="outline" size="sm" disabled={remove.isPending} onClick={() => remove.mutate({ workspaceId, userId: member.userId })}>Remove</Button>}
            </li>)}
          </ul>
        </>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error.message}</p>}
    </section>
  );
}
