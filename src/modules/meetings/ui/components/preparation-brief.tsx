"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTRPC } from "@/trpc/client";
import { Button } from "@/components/ui/button";

export function PreparationBrief({ meetingId }: { meetingId: string }) {
  const trpc = useTRPC();
  const client = useQueryClient();
  const options = trpc.meetings.getPreparationBrief.queryOptions({ id: meetingId });
  const query = useQuery({ ...options, staleTime: 0 });
  const refresh = () => client.invalidateQueries({ queryKey: options.queryKey });
  const generate = useMutation(trpc.meetings.generatePreparationBrief.mutationOptions({ onSuccess: refresh }));
  const dismiss = useMutation(trpc.meetings.dismissPreparationBrief.mutationOptions({ onSuccess: refresh }));
  const busy = generate.isPending || dismiss.isPending;
  return (
    <section className="w-full rounded-lg border p-4 space-y-3" aria-label="Meeting preparation brief" aria-busy={busy || query.isPending}>
      <h2 className="font-medium">Meeting preparation brief</h2>
      {query.isPending && <p role="status">Loading preparation brief…</p>}
      {query.isError && <div role="alert">Unable to load brief. <Button onClick={() => query.refetch()}>Retry</Button></div>}
      {generate.isError && <p role="alert">Generation failed. Your meeting is unchanged. Please retry.</p>}
      {dismiss.isError && <p role="alert">Unable to dismiss brief. Please retry.</p>}
      {query.data && <>
        {query.data.brief ? <p className="whitespace-pre-wrap break-words text-sm">{query.data.brief}</p> : <p className="text-sm text-muted-foreground">Generate a brief using your agenda and recent meeting history.</p>}
        {query.data.sources.length ? <div className="text-sm"><h3 className="font-medium">Available historical sources</h3><ul>{query.data.sources.map(source => <li key={source.id}>{source.name} ({source.id})</li>)}</ul></div> : <p className="text-sm">No prior meeting history exists.</p>}
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy} onClick={() => { dismiss.reset(); generate.mutate({ id: meetingId, force: !!query.data.brief }); }}>{generate.isPending ? "Generating…" : query.data.brief ? "Regenerate" : "Generate brief"}</Button>
          {query.data.brief && <Button variant="outline" disabled={busy} onClick={() => { generate.reset(); dismiss.mutate({ id: meetingId }); }}>{dismiss.isPending ? "Dismissing…" : "Dismiss"}</Button>}
        </div>
      </>}
    </section>
  );
}
