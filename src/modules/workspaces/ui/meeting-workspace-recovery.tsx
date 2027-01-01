"use client";

import Link from "next/link";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { useTRPC } from "@/trpc/client";

export function MeetingWorkspaceRecovery({ workspaceId, workspaceName }: { workspaceId: string; workspaceName: string }) {
  const trpc = useTRPC();
  const switchWorkspace = useMutation(trpc.workspaces.select.mutationOptions({
    // The server rechecks membership and sets the workspace cookie. Reload
    // the current URL (including its query/hash) to discard old cached data.
    onSuccess: () => window.location.reload(),
  }));

  return (
    <section className="mx-auto max-w-lg space-y-4 rounded-lg border bg-card p-6">
      <h1 className="text-xl font-semibold">Open this meeting in another workspace</h1>
      <p className="text-sm text-muted-foreground">
        This meeting belongs to {workspaceName}. Switch workspaces to open the link.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button disabled={switchWorkspace.isPending} onClick={() => switchWorkspace.mutate({ id: workspaceId })}>
          {switchWorkspace.isPending ? "Switching…" : `Switch to ${workspaceName}`}
        </Button>
        <Button asChild variant="outline"><Link href="/meetings">Back to meetings</Link></Button>
      </div>
      {switchWorkspace.isError && (
        <p role="alert" className="text-sm text-destructive">Unable to switch workspace. Your access may have changed. Try again.</p>
      )}
    </section>
  );
}
